/**
 * 校验报告导出（纯函数，无 DOM、无网络）。
 *
 * 三种格式分工：
 *   - HTML：单文件自包含，带样式与修复对比，双击即可看、可直接打印成 PDF；
 *   - Markdown：贴进工单 / PR / wiki / 聊天窗口，纯文本可 diff；
 *   - JSON：给 CI 或脚本消费（含 line/column/code/params/fix）。
 *
 * 所有用户可见文案由调用方以 labels 传入，模块本身不写死语言。
 */

const VERSION = 1;

/** 严重度展示顺序（error 在最前）。 */
const SEV_ORDER = { error: 0, warn: 1, info: 2 };

/** 报告里用到的默认文案（调用方没传时兜底，便于单测与命令行复用）。 */
const DEFAULT_LABELS = {
  reportTitle: 'Nginx / Apache config report',
  generatedAt: 'Generated',
  flavor: 'Config type',
  reportFlavor: 'Config type',
  version: 'Version',
  reportVersion: 'Version',
  summary: 'Summary',
  score: 'Score',
  scoreSecurity: 'Security',
  scorePerformance: 'Performance',
  scoreConformance: 'Conformance',
  issues: 'Findings',
  reportIssues: 'Findings',
  checked: 'Directives',
  sevError: 'Error',
  sevWarn: 'Warning',
  sevInfo: 'Suggestion',
  line: 'line',
  fixBad: 'Now',
  fixGood: 'Suggested',
  noIssues: 'No issues found.',
  footer: 'Static review generated locally in the browser; it does not replace nginx -t / apachectl configtest.',
  reportSource: 'Source',
  catSyntax: 'Syntax',
  catDeprecated: 'Deprecated',
  catSecurity: 'Security',
  catPerformance: 'Performance',
  catSemantics: 'Semantics',
  catConflict: 'Conflict',
};

function labelsOf(labels) {
  return Object.assign({}, DEFAULT_LABELS, labels || {});
}

function categoryLabel(labels, cat) {
  const key = 'cat' + String(cat || '').charAt(0).toUpperCase() + String(cat || '').slice(1);
  return labels[key] || cat || '';
}

function severityLabel(labels, sev) {
  if (sev === 'error') return labels.sevError;
  if (sev === 'warn') return labels.sevWarn;
  return labels.sevInfo;
}

/** 报告标题行（各格式共用）。 */
function headline(result, meta, labels) {
  return {
    title: labels.reportTitle,
    flavor: meta.flavor === 'apache' ? 'Apache' : 'Nginx',
    version: meta.version || 'mainline',
    generatedAt: meta.generatedAt || new Date().toISOString(),
    locale: meta.locale || '',
  };
}

/** 按类别聚合，顺序固定，空类别不输出。 */
function grouped(issues) {
  const order = ['syntax', 'deprecated', 'security', 'performance', 'semantics', 'conflict'];
  const map = {};
  for (const it of issues) (map[it.category] = map[it.category] || []).push(it);
  const out = [];
  for (const cat of order) if (map[cat] && map[cat].length) out.push({ category: cat, issues: map[cat] });
  for (const cat of Object.keys(map)) if (order.indexOf(cat) < 0) out.push({ category: cat, issues: map[cat] });
  return out;
}

function sorted(issues) {
  return issues.slice().sort((a, b) => {
    const s = (SEV_ORDER[a.severity] || 9) - (SEV_ORDER[b.severity] || 9);
    if (s !== 0) return s;
    if (a.category !== b.category) return a.category < b.category ? -1 : 1;
    return a.line - b.line;
  });
}

/** 人类可读的日期（不依赖 locale 数据，固定 YYYY-MM-DD HH:mm）。 */
export function formatStamp(iso) {
  const d = iso ? new Date(iso) : new Date();
  if (isNaN(d.getTime())) return String(iso || '');
  const p = (v) => String(v).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

/** 建议的文件名（不含路径）。 */
export function reportFilename(meta, ext) {
  const d = meta && meta.generatedAt ? new Date(meta.generatedAt) : new Date();
  const safe = isNaN(d.getTime()) ? new Date() : d;
  const p = (v) => String(v).padStart(2, '0');
  const stamp = safe.getFullYear() + p(safe.getMonth() + 1) + p(safe.getDate()) + '-' + p(safe.getHours()) + p(safe.getMinutes());
  const flavor = meta && meta.flavor === 'apache' ? 'apache' : 'nginx';
  return 'config-lint-' + flavor + '-' + stamp + '.' + String(ext || 'txt').replace(/^\./, '');
}

/* ============================== JSON ============================== */

/**
 * 机器可读报告。结构稳定，便于 CI 断言或二次处理。
 */
export function reportJson(result, meta) {
  const m = meta || {};
  const payload = {
    tool: 'nginx-config-lint',
    schema: VERSION,
    flavor: m.flavor === 'apache' ? 'apache' : 'nginx',
    version: m.version || 'mainline',
    generatedAt: m.generatedAt || new Date().toISOString(),
    summary: result.summary,
    score: result.score,
    stats: result.stats,
    ok: !!result.ok,
    issues: sorted(result.issues || []).map((it) => ({
      code: it.code,
      severity: it.severity,
      category: it.category,
      line: it.line,
      column: it.column,
      params: it.params || {},
      fix: it.fix || null,
    })),
  };
  return JSON.stringify(payload, null, 2);
}

/* ============================== Markdown ============================== */

function mdEscape(text) {
  return String(text == null ? '' : text)
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ');
}

/**
 * Markdown 报告。适合贴进工单、PR 评论、Wiki；代码块用围栏，复制即用。
 */
export function reportMarkdown(result, meta, labelsIn) {
  const labels = labelsOf(labelsIn);
  const m = meta || {};
  const head = headline(result, m, labels);
  const issues = sorted(result.issues || []);
  const out = [];

  out.push('# ' + head.title);
  out.push('');
  out.push('| ' + labels.reportFlavor + ' | ' + labels.reportVersion + ' | ' + labels.generatedAt + ' |');
  out.push('| --- | --- | --- |');
  out.push('| ' + head.flavor + ' | ' + mdEscape(head.version) + ' | ' + mdEscape(formatStamp(head.generatedAt)) + ' |');
  out.push('');

  const s = result.summary || { error: 0, warn: 0, info: 0, total: 0 };
  out.push('## ' + labels.summary);
  out.push('');
  out.push('- ' + labels.sevError + ': ' + (s.error || 0));
  out.push('- ' + labels.sevWarn + ': ' + (s.warn || 0));
  out.push('- ' + labels.sevInfo + ': ' + (s.info || 0));
  out.push('');

  if (result.score) {
    out.push('## ' + labels.score + ': ' + result.score.grade + ' (' + result.score.overall + '/100)');
    out.push('');
    out.push('- ' + labels.scoreSecurity + ': ' + result.score.security);
    out.push('- ' + labels.scorePerformance + ': ' + result.score.performance);
    out.push('- ' + labels.scoreConformance + ': ' + result.score.conformance);
    out.push('');
  }

  if (!issues.length) {
    out.push('## ' + labels.reportIssues);
    out.push('');
    out.push(labels.noIssues);
    out.push('');
  } else {
    out.push('## ' + labels.reportIssues + ' (' + issues.length + ')');
    out.push('');
    for (const group of grouped(issues)) {
      out.push('### ' + categoryLabel(labels, group.category) + ' (' + group.issues.length + ')');
      out.push('');
      for (const it of group.issues) {
        out.push('#### [' + severityLabel(labels, it.severity) + '] ' + mdEscape(ruleText(labels, it)));
        out.push('');
        out.push('- ' + labels.line + ': ' + it.line + ':' + it.column);
        out.push('- code: `' + it.code + '`');
        const help = helpText(labels, it);
        if (help) out.push('- ' + mdEscape(help));
        if (it.fix && it.fix.bad) {
          out.push('');
          out.push(labels.fixBad + ':');
          out.push('');
          out.push('```');
          out.push(String(it.fix.bad));
          out.push('```');
        }
        if (it.fix && it.fix.good) {
          out.push('');
          out.push(labels.fixGood + ':');
          out.push('');
          out.push('```');
          out.push(String(it.fix.good));
          out.push('```');
        }
        out.push('');
      }
    }
  }

  out.push('---');
  out.push('');
  out.push(footerWithOrigin(labels.footer, m.originUrl, false));
  out.push('');
  return out.join('\n');
}

function tplText(template, params) {
  return String(template == null ? "" : template).replace(/\{(\w+)\}/g, (all, key) =>
    params && params[key] != null ? String(params[key]) : all,
  );
}

/** 规则主文案（labels.rules[code]）。 */
export function ruleText(labels, issue) {
  const raw = labels && labels.rules && labels.rules[issue.code];
  return raw ? tplText(raw, issue.params) : issue.code;
}

/** 规则补充说明（labels.rules[code + ".help"]）。 */
export function helpText(labels, issue) {
  const raw = labels && labels.rules && labels.rules[issue.code + ".help"];
  return raw ? tplText(raw, issue.params) : "";
}

/**
 * 组装报告脚注：优先带来源 URL（当前页面域名 + 路径），并附免责声明。
 * @param {string} footer 基础脚注文案
 * @param {string} originUrl 当前页面完整地址
 */
export function footerWithOrigin(footer, originUrl, html) {
  const url = originUrl ? String(originUrl) : "";
  const base = String(footer || "");
  if (!url) return base;
  const sep = html ? "<br>" : "\n";
  return "报告来源：" + url + sep + base;
}
/* ============================== HTML ============================== */

function escHtml(value) {
  return String(value == null ? "" : value).replace(/[&<>"']/g, (ch) => {
    if (ch === "&") return "&amp;";
    if (ch === "<") return "&lt;";
    if (ch === ">") return "&gt;";
    if (ch === '"') return "&quot;";
    return "&#39;";
  });
}

/** 关闭标签用拼接写法，避免源码里出现 </ 序列（内联进 <script> 时会被 HTML 解析器截断）。 */
const LT = "<";
const SLASH = "/";
function closeTag(name) {
  return LT + SLASH + name + ">";
}

const REPORT_CSS = [
  ":root{--ink:#1f2430;--soft:#5b6472;--line:#e3e7f0;--bg:#f7f8fc;--surface:#fff;--brand:#0f766e;--err:#c0392b;--warn:#b9770e;--info:#0f766e;}",
  "*{box-sizing:border-box}",
  "body{margin:0;padding:32px 20px 56px;background:var(--bg);color:var(--ink);font:15px/1.65 system-ui,-apple-system,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif}",
  ".wrap{max-width:1000px;margin:0 auto}",
  "header{display:flex;flex-wrap:wrap;align-items:baseline;gap:12px;margin-bottom:8px}",
  "h1{font-size:26px;margin:0;letter-spacing:-.02em}",
  ".meta{color:var(--soft);font-size:13px;display:flex;flex-wrap:wrap;gap:14px}",
  ".cards{display:flex;flex-wrap:wrap;gap:12px;margin:20px 0}",
  ".card{flex:1 1 150px;background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:14px 16px}",
  ".card__num{font-size:26px;font-weight:800;line-height:1.1}",
  ".card__label{font-size:12px;color:var(--soft);text-transform:uppercase;letter-spacing:.04em}",
  ".card--err .card__num{color:var(--err)}",
  ".card--warn .card__num{color:var(--warn)}",
  ".card--info .card__num{color:var(--info)}",
  ".score{display:flex;flex-wrap:wrap;gap:20px;align-items:center;background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:16px 18px;margin-bottom:22px}",
  ".grade{width:64px;height:64px;border-radius:50%;display:grid;place-items:center;font-size:26px;font-weight:800;color:var(--brand);border:3px solid currentColor;flex:none}",
  ".bars{flex:1 1 260px;display:grid;gap:8px}",
  ".bar{display:grid;grid-template-columns:6.5em 1fr 2.5em;gap:10px;align-items:center;font-size:13px;color:var(--soft)}",
  ".bar__track{height:7px;border-radius:999px;background:#e8ebf3;overflow:hidden}",
  ".bar__fill{display:block;height:100%;background:var(--brand);border-radius:999px}",
  "h2{font-size:18px;margin:26px 0 12px;padding-bottom:6px;border-bottom:1px solid var(--line)}",
  "h3{font-size:15px;margin:18px 0 8px;color:var(--soft)}",
  ".issue{background:var(--surface);border:1px solid var(--line);border-left:4px solid var(--info);border-radius:8px;padding:14px 16px;margin-bottom:10px;break-inside:avoid}",
  ".issue--error{border-left-color:var(--err)}",
  ".issue--warn{border-left-color:var(--warn)}",
  ".issue--info{border-left-color:var(--info)}",
  ".issue__head{display:flex;flex-wrap:wrap;align-items:baseline;gap:10px;margin-bottom:4px}",
  ".sev{font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.06em}",
  ".sev--error{color:var(--err)}",
  ".sev--warn{color:var(--warn)}",
  ".sev--info{color:var(--info)}",
  ".issue__title{font-weight:700;font-size:15px}",
  ".issue__pos{margin-left:auto;font:12px ui-monospace,Consolas,monospace;color:var(--soft);white-space:nowrap}",
  ".issue__help{margin:0;color:var(--soft);font-size:14px}",
  ".issue__code{display:inline-block;margin-top:8px;padding:2px 6px;border:1px solid var(--line);border-radius:4px;background:#f2f4f9;font:11px ui-monospace,Consolas,monospace;color:var(--soft)}",
  ".fix{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:10px}",
  ".fix__col{border:1px solid var(--line);border-radius:6px;overflow:hidden;background:#fafbfe}",
  ".fix__head{padding:3px 10px;font-size:11px;font-weight:800;border-bottom:1px solid var(--line)}",
  ".fix__col--bad .fix__head{color:var(--err)}",
  ".fix__col--good .fix__head{color:#1e8449}",
  ".fix pre{margin:0;padding:10px;font:11.5px/1.55 ui-monospace,Consolas,monospace;white-space:pre-wrap;word-break:break-word}",
  ".empty{background:var(--surface);border:1px dashed var(--line);border-radius:10px;padding:28px;text-align:center;color:#1e8449;font-weight:600}",
  "footer{margin-top:28px;padding-top:12px;border-top:1px solid var(--line);color:var(--soft);font-size:12px}",
  "@media (max-width:720px){.fix{grid-template-columns:1fr}}",
  "@media print{body{background:#fff;padding:0}.cards,.score{break-inside:avoid}h2{break-after:avoid}}",
].join("");
﻿
/**
 * 单文件 HTML 报告：样式内联、无外部资源，双击即可打开；浏览器打印可直接存成 PDF。
 * 注意：所有关闭标签都用 closeTag() 生成，源码里不出现 </ 序列。
 */
export function reportHtml(result, meta, labelsIn) {
  const labels = labelsOf(labelsIn);
  const m = meta || {};
  const head = headline(result, m, labels);
  const issues = sorted(result.issues || []);
  const s = result.summary || { error: 0, warn: 0, info: 0, total: 0 };
  const a = [];

  a.push("<!doctype html>");
  a.push('<html lang="' + escHtml(m.lang || "zh-CN") + '">');
  a.push("<head>");
  a.push('<meta charset="utf-8" />');
  a.push('<meta name="viewport" content="width=device-width,initial-scale=1" />');
  a.push("<title>" + escHtml(head.title + " · " + head.flavor) + closeTag("title"));
  a.push("<style>" + REPORT_CSS + closeTag("style"));
  a.push(closeTag("head"));
  a.push("<body><div class=\"wrap\">");

  a.push("<header>");
  a.push("<h1>" + escHtml(head.title) + closeTag("h1"));
  a.push('<div class="meta">');
  a.push("<span>" + escHtml(labels.reportFlavor) + ": <strong>" + escHtml(head.flavor) + closeTag("strong") + closeTag("span"));
  a.push("<span>" + escHtml(labels.reportVersion) + ": " + escHtml(head.version) + closeTag("span"));
  a.push("<span>" + escHtml(labels.generatedAt) + ": " + escHtml(formatStamp(head.generatedAt)) + closeTag("span"));
  a.push(closeTag("div") + closeTag("header"));

  a.push('<div class="cards">');
  a.push(card("card--err", s.error || 0, labels.sevError));
  a.push(card("card--warn", s.warn || 0, labels.sevWarn));
  a.push(card("card--info", s.info || 0, labels.sevInfo));
  a.push(card("", result.stats ? result.stats.directives : 0, labels.checked || "directives"));
  a.push(closeTag("div"));

  if (result.score) {
    a.push('<div class="score">');
    a.push('<div class="grade">' + escHtml(result.score.grade) + closeTag("div"));
    a.push('<div class="bars">');
    const rows = [
      [labels.scoreSecurity, result.score.security],
      [labels.scorePerformance, result.score.performance],
      [labels.scoreConformance, result.score.conformance],
    ];
    for (const row of rows) {
      a.push(scoreRow(row[0], Number(row[1] || 0)));
    }
    a.push(closeTag("div") + closeTag("div"));
  }

  if (!issues.length) {
    a.push('<div class="empty">' + escHtml(labels.noIssues) + closeTag("div"));
  } else {
    a.push("<h2>" + escHtml(labels.reportIssues) + " (" + issues.length + ")" + closeTag("h2"));
    for (const group of grouped(issues)) {
      a.push("<h3>" + escHtml(categoryLabel(labels, group.category)) + " (" + group.issues.length + ")" + closeTag("h3"));
      for (const it of group.issues) a.push(issueCard(it, labels));
    }
  }

  if (m.originUrl) {
    a.push('<footer><p class="nl-report-src">' + escHtml(labels.reportSource || "报告来源") + "：" +
      '<a href="' + escHtml(m.originUrl) + '">' + escHtml(m.originUrl) + "</a></p>");
    a.push("<p>" + escHtml(labels.footer) + "</p>" + closeTag("footer"));
  } else {
    a.push("<footer>" + escHtml(labels.footer) + closeTag("footer"));
  }
  a.push(closeTag("div") + closeTag("body") + closeTag("html"));
  return a.join("\n");
}

/** 统计卡片。 */
function card(modifier, value, label) {
  const cls = "card" + (modifier ? " " + modifier : "");
  return '<div class="' + cls + '"><div class="card__num">' + Number(value || 0) +
    closeTag('div') + '<div class="card__label">' + escHtml(label) + closeTag('div') + closeTag('div');
}

/** 评分条。 */
function scoreRow(label, value) {
  return '<div class="bar"><span>' + escHtml(label) +
    closeTag('span') + '<span class="bar__track"><i class="bar__fill" style="width:' + value + '%">' + closeTag('i') + closeTag('span') +
    "<span>" + value + closeTag("span") + closeTag("div");
}

/** 单条问题卡片（含修复对比）。 */
function issueCard(it, labels) {
  const sev = escHtml(it.severity);
  const parts = [];
  parts.push('<article class="issue issue--' + sev + '">');
  parts.push('<div class="issue__head">');
  parts.push('<span class="sev sev--' + sev + '">' + escHtml(severityLabel(labels, it.severity)) + closeTag("span"));
  parts.push('<span class="issue__title">' + escHtml(ruleText(labels, it)) + closeTag("span"));
  parts.push('<span class="issue__pos">' + escHtml(labels.line) + " " + it.line + ":" + it.column + closeTag("span"));
  parts.push(closeTag("div"));
  const help = helpText(labels, it);
  if (help) parts.push('<p class="issue__help">' + escHtml(help) + closeTag("p"));
  if (it.fix && (it.fix.bad || it.fix.good)) {
    parts.push('<div class="fix">');
    if (it.fix.bad) parts.push(fixCol("bad", labels.fixBad, it.fix.bad));
    if (it.fix.good) parts.push(fixCol("good", labels.fixGood, it.fix.good));
    parts.push(closeTag("div"));
  }
  parts.push('<span class="issue__code">' + escHtml(it.code) + closeTag("span"));
  parts.push(closeTag("article"));
  return parts.join("");
}

/** 修复对比的一栏。 */
function fixCol(modifier, label, code) {
  return '<div class="fix__col fix__col--' + modifier + '"><div class="fix__head">' + escHtml(label) +
    closeTag('div') + '<pre>' + escHtml(code) + closeTag('pre') + closeTag('div');
}

/* ============================== 打包 ============================== */

const FORMATS = {
  html: { ext: "html", mime: "text/html;charset=utf-8" },
  md: { ext: "md", mime: "text/markdown;charset=utf-8" },
  json: { ext: "json", mime: "application/json;charset=utf-8" },
};

/**
 * 统一出口：返回 { filename, mime, content }，页面拿到后直接落盘或交给打印。
 * @param {"html"|"md"|"json"} format
 */
export function buildReport(format, result, meta, labels) {
  const key = String(format || "html").toLowerCase();
  const spec = FORMATS[key] || FORMATS.html;
  let content;
  if (key === "md") content = reportMarkdown(result, meta, labels);
  else if (key === "json") content = reportJson(result, meta);
  else content = reportHtml(result, meta, labels);
  return { filename: reportFilename(meta, spec.ext), mime: spec.mime, content: content };
}

/** 可选格式清单（供 UI 渲染按钮）。 */
export function listReportFormats() {
  return [
    { id: "html", ext: "html", mime: FORMATS.html.mime },
    { id: "md", ext: "md", mime: FORMATS.md.mime },
    { id: "json", ext: "json", mime: FORMATS.json.mime },
  ];
}

