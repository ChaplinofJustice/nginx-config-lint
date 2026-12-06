/**
 * Nginx / Apache 配置的「编辑增强」能力（纯函数，无 DOM、无网络）：
 *   - 一键格式化：统一缩进、对齐括号、整理空行；
 *   - 注释式忽略：# nginx-lint-disable / -next-line；
 *   - 规则集预设：基础 / 生产加固 / 性能 / 极简；
 *   - 一键快速修复：把可标准化的整改直接改写到原文；
 *   - 复杂度评估：统计块、正则、rewrite 并给拆分建议；
 *   - 自定义规则导入：对外部 JSON 规则做校验与归一。
 */

const SEVERITY_RANK = { error: 0, warn: 1, info: 2 };

/* ============================== 格式化 ============================== */

/** 需要开新缩进层的块头（nginx）。 */
const NGINX_BLOCK_HEADS = new Set(['http', 'server', 'location', 'if', 'upstream', 'events', 'stream', 'types', 'map', 'geo', 'limit_except', 'mail', 'split_clients', 'charset_map', 'match', 'zone']);

/**
 * 把一行拆成「可格式化单元」：留着注释、引号与块符号，避免误伤内容。
 * 返回 token 序列，token.type ∈ word|string|comment|punct|lbrace|rbrace|semicolon。
 */
export function splitLine(line, flavor) {
  const src = String(line ?? '');
  const out = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t') { i++; continue; }
    if (ch === '#') { out.push({ type: 'comment', value: src.slice(i) }); break; }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < src.length && src[j] !== quote) {
        if (src[j] === '\\') j++;
        j++;
      }
      out.push({ type: 'string', value: src.slice(i, j + 1), quote });
      i = j + 1;
      continue;
    }
    if (flavor === 'apache' && ch === '<') {
      const close = src.indexOf('>', i);
      const raw = close < 0 ? src.slice(i) : src.slice(i, close + 1);
      const isClose = raw.charAt(1) === '/';
      out.push({ type: isClose ? 'rbrace' : 'lbrace', value: raw, apache: true });
      i += raw.length;
      continue;
    }
    if (ch === '{') { out.push({ type: 'lbrace', value: '{' }); i++; continue; }
    if (ch === '}') { out.push({ type: 'rbrace', value: '}' }); i++; continue; }
    if (ch === ';') { out.push({ type: 'semicolon', value: ';' }); i++; continue; }
    let j = i;
    while (j < src.length && !/[\s;{}]/.test(src[j]) && src[j] !== '#' && !(flavor === 'apache' && src[j] === '<')) j++;
    out.push({ type: 'word', value: src.slice(i, j) });
    i = j;
  }
  return out;
}

/**
 * 一键格式化：把配置按统一风格重新排版。
 * 规则：每层缩进 4 空格；server/location 等块前留一个空行；连续空行压成一个；
 * 行内多条指令拆成多行；块头与 } 各自成行。
 *
 * @returns {{ text: string, changed: number }} changed 表示有多少行被调整过
 */
export function formatConfig(text, options = {}) {
  const flavor = options.flavor === 'apache' ? 'apache' : 'nginx';
  const indentUnit = options.indent === 2 ? '  ' : '    ';
  const src = String(text ?? '').replace(/\r\n/g, '\n');
  if (!src.trim()) return { text: src, changed: 0 };

  const before = src.split('\n');
  const out = [];
  let depth = 0;
  let blankPending = false;

  const pushBlank = () => {
    if (!out.length) return;
    if (out[out.length - 1] === '') return;
    out.push('');
  };

  const emit = (line) => {
    if (line === '') { blankPending = true; return; }
    if (blankPending && out.length && out[out.length - 1] !== '') out.push('');
    blankPending = false;
    out.push(line);
  };

  for (const rawLine of before) {
    const trimmedAll = rawLine.trim();
    if (!trimmedAll) { blankPending = true; continue; }
    if (trimmedAll.startsWith('#')) {
      emit(indentUnit.repeat(depth) + trimmedAll);
      continue;
    }

    const tokens = splitLine(rawLine, flavor);
    if (!tokens.length) { blankPending = true; continue; }

    // 收集本行要输出的语句：块头 / 普通语句 / 结束符
    let current = [];
    let leadingClose = 0;
    const flushCurrent = (suffix) => {
      if (!current.length) return;
      let textLine = current.map((t) => t.value).join(' ') + (suffix || '');
      textLine = textLine.replace(/\s+([;,])/g, '$1');
      textLine = textLine.replace(/\s*\{\s*$/, ' {');
      if (suffix === '{') {
        // 块前留空行（顶层除外）
        emit(indentUnit.repeat(depth) + textLine);
        depth += 1;
      } else {
        emit(indentUnit.repeat(depth) + textLine);
      }
      current = [];
    };

    for (let k = 0; k < tokens.length; k++) {
      const tk = tokens[k];
      if (tk.type === 'lbrace') {
        if (flavor === 'apache') {
          // Apache 段落头（<VirtualHost *:80>）
          emit(indentUnit.repeat(depth) + tk.value);
          depth += 1;
        } else {
          flushCurrent('{');
        }
      } else if (tk.type === 'rbrace') {
        // 先输出当前语句（块前可能还有指令）
        flushCurrent();
        depth = Math.max(0, depth - 1);
        if (flavor === 'apache') {
          emit(indentUnit.repeat(depth) + tk.value);
        } else {
          emit(indentUnit.repeat(depth) + '}');
        }
      } else if (tk.type === 'semicolon') {
        flushCurrent(';');
      } else if (tk.type === 'comment') {
        // 行尾注释：跟在语句后面
        if (current.length) {
          emit(indentUnit.repeat(depth) + current.map(t => t.value).join(' ') + '  ' + tk.value);
          current = [];
        } else {
          emit(indentUnit.repeat(depth) + tk.value);
        }
      } else {
        current.push(tk);
      }
    }
    flushCurrent();
  }

  let result = out.join('\n').replace(/\n{3,}/g, '\n\n');
  if (!result.endsWith('\n')) result += '\n';

  // 统计改动的行数（按行比较，粗略但足够提示用户）
  const after = result.split('\n');
  let changed = 0;
  const max = Math.max(before.length, after.length);
  for (let i = 0; i < max; i++) {
    const a = (before[i] || '').trim();
    const b = (after[i] || '').trim();
    if (a !== b) changed += 1;
  }
  return { text: result, changed };
}

/* ============================== 注释式忽略 ============================== */

/** 忽略注释的写法：本行 / 下一行 / 整份文件。 */
const DIRECTIVE_RE = /#\s*nginx-lint-([a-z-]+)(?:\s+([a-z0-9-_.]+))?/i;

/**
 * 解析注释式忽略指令，返回被忽略的行号与全局开关。
 *   # nginx-lint-disable            → 忽略整份文件
 *   # nginx-lint-disable-next-line  → 忽略下一行
 *   # nginx-lint-disable            → 出现在某行行尾时忽略该行
 *   # nginx-lint-disable security.autoindex-on → 只忽略指定规则
 */
export function parseIgnores(text) {
  const lines = String(text ?? '').split('\n');
  const lineSet = new Set();
  const ruleMap = new Map(); // line -> Set(rule)
  let wholeFile = false;
  lines.forEach((line, idx) => {
    const m = line.match(DIRECTIVE_RE);
    if (!m) return;
    const action = String(m[1]).toLowerCase();
    const rule = m[2] ? String(m[2]).toLowerCase() : null;
    const addLine = (no) => {
      if (rule) {
        if (!ruleMap.has(no)) ruleMap.set(no, new Set());
        ruleMap.get(no).add(rule);
      } else {
        lineSet.add(no);
      }
    };
    if (action === 'disable-next-line') { addLine(idx + 2); return; }
    if (action === 'disable-line') { addLine(idx + 1); return; }
    if (action === 'disable') {
      if (line.trim().startsWith('#')) wholeFile = true;
      else addLine(idx + 1);
    }
  });
  return { wholeFile, lines: lineSet, rules: ruleMap };
}

/** 某一行的问题是否被注释忽略。 */
export function isIgnored(ignore, issue) {
  if (!ignore) return false;
  if (ignore.wholeFile) return true;
  if (ignore.lines.has(issue.line)) return true;
  const rules = ignore.rules.get(issue.line);
  if (!rules) return false;
  if (rules.has(String(issue.code).toLowerCase())) return true;
  return rules.has(String(issue.code).split('.')[0].toLowerCase());
}

/* ============================== 规则集预设 ============================== */

/**
 * 规则集预设。preset 会覆盖 disabledRules：
 *   base     基础校验（只看语法与崩溃类）
 *   prod     生产安全加固（安全 + 弃用 + 语法全开，性能提示保留）
 *   perf     性能优化（性能/语义全开，安全降为附录）
 *   minimal  极简（只看错误级）
 *   all      全量（默认）
 */
export const RULE_PRESETS = {
  base: { id: 'base', severities: ['error'], categories: ['syntax'], keepSecurity: true },
  prod: { id: 'prod', severities: ['error', 'warn'], categories: null },
  perf: { id: 'perf', severities: ['error', 'warn', 'info'], categories: ['performance', 'semantics', 'syntax'] },
  minimal: { id: 'minimal', severities: ['error'], categories: null },
  all: { id: 'all', severities: ['error', 'warn', 'info'], categories: null },
};

/**
 * 按预设把规则筛成「要关闭的清单」，交给 lintConfig 的 disabledRules。
 * @param {string} presetId
 * @param {Array<{code:string,severity:string,category:string}>} rules listRules() 的结果
 */
export function presetDisabledRules(presetId, rules) {
  const preset = RULE_PRESETS[presetId] || RULE_PRESETS.all;
  if (preset.id === 'all') return [];
  const out = [];
  for (const rule of rules || []) {
    if (preset.severities.indexOf(rule.severity) < 0) { out.push(rule.code); continue; }
    if (preset.categories && preset.categories.indexOf(rule.category) < 0) {
      // 基础预设仍保留安全类的高危项
      if (preset.keepSecurity && rule.category === 'security') continue;
      out.push(rule.code);
    }
  }
  return out;
}


/* ============================== AUTO FIX ============================== */

/**
 * 可自动修复的规则 → 修复动作。
 * 原则：凡是在 FIX_SAMPLES 里给出了「确定性的建议写法」的规则，尽量都能一键修复；
 * 只有需要跨块或结构性改写的（add-header-inherit、location-order、default-server-missing、
 * if-is-evil 等）才跳过，避免改出错的配置。
 *
 * kind 语义：
 *   replaceLine   把 issue 所在行整体替换成 code（保留原缩进）
 *   replaceWord   把该行里的 from 换成 to（用于「last→break」「加 always」这类局部改写）
 *   insertBlock   在指定块头之后插入 code
 *   insertAfter   在 issue 行之后插入 code
 *   insertIn      在 issue 所在块内插入 code（紧跟 issue 行）
 *   stripWord     删掉该行里的某个词（http2 / ssl on）
 *   swapDenyAllow 把 deny/allow 顺序对调
 *   splitHttp2    把 listen ... http2 拆成 listen ... + http2 on
 *   replaceAlias  修正 alias 结尾斜杠
 *   commentLine   把该行注释掉（http2_push 已移除）
 */
export const AUTO_FIXES = {
  // ---- 安全 ----
  'security.server-tokens-default': { kind: 'insertBlock', code: 'server_tokens off;', where: 'http' },
  'security.server-tokens-on': { kind: 'replaceLine', code: 'server_tokens off;' },
  'security.autoindex-on': { kind: 'replaceLine', code: 'autoindex off;' },
  'security.add-header-without-always': { kind: 'addAlways' },
  'security.missing-hsts': { kind: 'insertBlock', code: 'add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;', where: 'server' },
  'security.deny-all-except': { kind: 'swapDenyAllow' },
  'security.ssl-protocols-weak': { kind: 'replaceLine', code: 'ssl_protocols TLSv1.2 TLSv1.3;' },
  'security.ssl-protocols-unset': { kind: 'insertBlock', code: 'ssl_protocols TLSv1.2 TLSv1.3;', where: 'http' },
  'security.ssl-ciphers-weak': { kind: 'replaceLine', code: 'ssl_ciphers ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384;' },
  'security.stub-status-open': { kind: 'insertAfter', code: 'allow 10.0.0.0/8;\ndeny all;' },
  'security.svn-git-exposed': { kind: 'insertAfter', code: 'deny all;' },
  'security.hidden-file-exposed': { kind: 'insertAfter', code: 'location ~ /\.(?!well-known/)[^/]+ {\n    deny all;\n}' },
  'security.proxy-set-header-authorization': { kind: 'replaceLine', code: 'proxy_set_header Host $host;' },
  'semantics.default-server-missing': { kind: 'addDefaultServer' },

  // ---- 性能 ----
  'performance.sendfile-missing': { kind: 'insertBlock', code: 'sendfile on;\ntcp_nopush on;', where: 'http' },
  'performance.gzip-missing': { kind: 'insertBlock', code: 'gzip on;\ngzip_types text/css application/javascript application/json image/svg+xml;', where: 'http' },
  'performance.missing-cache-expires': { kind: 'insertBlock', code: 'expires 1h;', where: 'http' },
  'performance.open-file-cache-missing': { kind: 'insertBlock', code: 'open_file_cache max=2000 inactive=60s;\nopen_file_cache_valid 60s;\nopen_file_cache_min_uses 2;', where: 'http' },
  'performance.proxy-http-version': { kind: 'insertAfter', code: 'proxy_http_version 1.1;\nproxy_set_header Connection "";' },
  'performance.tcp-nopush-wrong': { kind: 'replaceLine', code: 'tcp_nopush on;' },
  'performance.worker-connections-low': { kind: 'replaceLine', code: 'worker_connections 10240;' },
  'performance.client-max-body-size-default': { kind: 'replaceLine', code: 'client_max_body_size 32m;' },
  'performance.static-cache-missing': { kind: 'insertIn', code: 'expires 30d;\nadd_header Cache-Control "public, immutable" always;' },

  // ---- 语义 / 语法 ----
  'semantics.rewrite-in-location-missing-flag': { kind: 'appendWord', from: null, to: 'break' },
  'semantics.rewrite-last-in-location': { kind: 'replaceWord', from: 'last', to: 'break' },
  'semantics.alias-trailing-slash': { kind: 'aliasAddSlash' },
  'security.alias-traversal': { kind: 'aliasAddSlash' },
  'semantics.proxy-pass-uri-ignored': { kind: 'proxyStripUri' },

  // ---- 废弃 ----
  'deprecated.http2-listen': { kind: 'splitHttp2' },
  'deprecated.ssl-on': { kind: 'stripWord', word: 'ssl' },
  'deprecated.http2-push': { kind: 'commentLine' },
};

/** 为一条问题规划修复动作；不支持返回 null。 */
export function planFix(issue, text) {
  if (!issue || !issue.code) return null;
  const spec = AUTO_FIXES[issue.code];
  if (!spec) return null;
  const lines = String(text ?? '').split('\n');
  const idx = Math.max(0, (issue.line || 1) - 1);
  const raw = lines[idx] || '';
  const indent = (raw.match(/^[ \t]*/) || [''])[0];

  if (spec.kind === 'replaceLine') {
    return { kind: 'replace', line: issue.line, lines: [indent + spec.code] };
  }
  if (spec.kind === 'replaceWord') {
    const fixed = raw.replace(new RegExp('\\b' + spec.from + '\\b'), spec.to);
    if (fixed === raw) return null;
    return { kind: 'replace', line: issue.line, lines: [fixed] };
  }
  if (spec.kind === 'appendWord') {
    // 在行尾（分号前）追加一个词，如 rewrite 补 break
    const fixed = raw.replace(/;\s*$/, ' ' + spec.to + ';');
    if (fixed === raw) return null;
    return { kind: 'replace', line: issue.line, lines: [fixed] };
  }
  if (spec.kind === 'addAlways') {
    const fixed = raw.replace(/(\badd_header\s+[^;]+?)\s*;\s*$/, '$1 always;');
    if (fixed === raw) return null;
    return { kind: 'replace', line: issue.line, lines: [fixed] };
  }
  if (spec.kind === 'stripWord') {
    const fixed = raw.replace(new RegExp('\\s+' + spec.word + '(?=\\b|\\s|$)', 'i'), '');
    if (fixed === raw) return null;
    return { kind: 'replace', line: issue.line, lines: [fixed] };
  }
  if (spec.kind === 'commentLine') {
    return { kind: 'replace', line: issue.line, lines: [indent + '# ' + raw.trim()] };
  }
  if (spec.kind === 'insertAfter') {
    // 插入的行与问题行同层级，用相同缩进（proxy_http_version 和 proxy_pass 是平级指令）
    return { kind: 'insert', at: issue.line + 1, lines: spec.code.split('\n').map((c) => indent + c.trim()) };
  }
  if (spec.kind === 'insertIn') {
    // 插到 issue 所在 location 块内（紧跟 issue 行，缩进比问题行多一层）
    return { kind: 'insert', at: issue.line + 1, lines: spec.code.split('\n').map((c) => indent + '    ' + c.trim()) };
  }
  if (spec.kind === 'insertBlock') {
    const target = findBlockLine(lines, spec.where);
    if (target < 0) return null;
    const baseIndent = indentOf(lines, target - 1) + '    ';
    const block = spec.code.split('\n').map((c) => (c.startsWith('    ') ? baseIndent + c.slice(4) : baseIndent + c.trim()));
    return { kind: 'insert', at: target, lines: block };
  }
  if (spec.kind === 'swapDenyAllow') {
    let allowIdx = -1;
    for (let i = idx + 1; i < lines.length; i++) {
      if (/^\s*allow\s/.test(lines[i])) { allowIdx = i; break; }
      if (/^\s*\}/.test(lines[i])) break;
    }
    if (allowIdx < 0) return null;
    return { kind: 'swap', a: idx + 1, b: allowIdx + 1 };
  }
  if (spec.kind === 'splitHttp2') {
    const fixed = raw.replace(/\s+http2\b/, '');
    if (fixed === raw) return null;
    return { kind: 'replace', line: issue.line, lines: [fixed, indent + 'http2 on;'] };
  }
  if (spec.kind === 'aliasAddSlash') {
    // alias 结尾斜杠补全：把 alias /path 改成 alias /path/（与 location 对齐）
    const fixed = raw.replace(/(\balias\s+\S+?)(;\s*)$/, (m, p, semi) => p.endsWith('/') ? m : p + '/' + semi);
    if (fixed === raw) return null;
    return { kind: 'replace', line: issue.line, lines: [fixed] };
  }
  if (spec.kind === 'addDefaultServer') {
    const port = issue.params && issue.params.port;
    for (let i = idx; i < lines.length; i++) {
      if (/^\s*\}/.test(lines[i]) && i > idx) break;
      if (new RegExp('^\\s*listen\\s+' + port + '\\b').test(lines[i])) {
        if (/\bdefault_server\b/.test(lines[i])) return null;
        const fixed = lines[i].replace(new RegExp('(listen\\s+' + port + ')'), '$1 default_server');
        return { kind: 'replace', line: i + 1, lines: [fixed] };
      }
    }
    return null;
  }
  return null;
}
function findBlockLine(lines, name) {
  const re = new RegExp('^\\s*' + name + '\\b[^{]*\\{');
  for (let i = 0; i < lines.length; i++) {
    if (!re.test(lines[i])) continue;
    // 跳过块头之后的空行与注释，插到第一条实际指令之前（缩进按块头的子级算）
    let at = i + 1;
    while (at < lines.length && (lines[at].trim() === '' || lines[at].trim().startsWith('#'))) at += 1;
    return at + 1;
  }
  return -1;
}

function indentOf(lines, lineNo) {
  const raw = lines[lineNo - 1] || '';
  return (raw.match(/^[ \t]*/) || [''])[0];
}

/** 应用一批补丁（从后往前，避免行号漂移）。 */
export function applyFixes(text, plans) {
  const list = (plans || []).filter(Boolean);
  const srcText = String(text == null ? '' : text);
  if (!list.length) return { text: srcText, applied: 0 };
  const src = srcText.split('\n');

  // 模型：所有补丁都基于「原始行号」。先收集每行之前要插入的内容，
  // 再按原顺序重建行数组，彻底避免行号漂移导致的错位。
  const beforeInserts = new Map(); // line(1起) -> [行...]
  const replaced = new Map();     // line -> [行...]
  const swapped = new Map();      // line -> 目标行
  let applied = 0;

  for (const p of list) {
    if (p.kind === 'insert') {
      const at = Math.max(1, Number(p.at) || 1);
      if (!beforeInserts.has(at)) beforeInserts.set(at, []);
      beforeInserts.get(at).push(...(p.lines || []));
      applied += 1;
    } else if (p.kind === 'replace') {
      replaced.set(Number(p.line), p.lines || []);
      applied += 1;
    } else if (p.kind === 'swap') {
      swapped.set(Number(p.a), Number(p.b));
      swapped.set(Number(p.b), Number(p.a));
      applied += 1;
    }
  }

  const out = [];
  const total = src.length;
  for (let line = 1; line <= total + 1; line++) {
    const ins = beforeInserts.get(line);
    if (ins && ins.length) out.push(...ins);
    if (line > total) break;
    const rep = replaced.get(line);
    if (rep) {
      out.push(...rep);
      continue;
    }
    const sw = swapped.get(line);
    out.push(sw ? src[sw - 1] : src[line - 1]);
  }

  return { text: out.join('\n'), applied };
}

/* ============================== COMPLEXITY ============================== */

/** 配置复杂度：规模类统计 + 0~100 分值（越高越臃肿）与拆分建议。 */
export function analyzeComplexity(text) {
  const lines = String(text ?? '').split('\n');
  let serverBlocks = 0;
  let locationBlocks = 0;
  let ifBlocks = 0;
  let upstreamBlocks = 0;
  let regexLocations = 0;
  let rewrites = 0;
  let includeCount = 0;
  let directives = 0;
  let depth = 0;
  let maxDepth = 0;

  for (const raw of lines) {
    const line = raw.replace(/#.*$/, '');
    const open = (line.match(/\{/g) || []).length;
    const close = (line.match(/\}/g) || []).length;
    if (/^\s*server\s*\{/.test(line)) serverBlocks += 1;
    if (/^\s*location\s+/.test(line)) {
      locationBlocks += 1;
      if (/^\s*location\s+(~|~\*)/.test(line)) regexLocations += 1;
    }
    if (/^\s*if\s*\(/.test(line)) ifBlocks += 1;
    if (/^\s*upstream\s+/.test(line)) upstreamBlocks += 1;
    // rewrite 可能和 location 写在同一行，用「词边界 + 空格」在全行匹配
    if (/(^|[\s{;])rewrite\s+/.test(line)) rewrites += 1;
    if (/^\s*include\s+/.test(line)) includeCount += 1;
    // 指令数：统计行内分号（一行可能有多条）
    directives += (line.match(/;/g) || []).length;
    depth += open - close;
    if (depth > maxDepth) maxDepth = depth;
  }

  const score = Math.min(100, Math.round(
    Math.min(30, lines.length / 12) +
      Math.min(24, serverBlocks * 6) +
      Math.min(24, locationBlocks * 3) +
      Math.min(10, regexLocations * 4) +
      Math.min(8, rewrites * 2) +
      Math.min(6, ifBlocks * 3) +
      Math.min(6, Math.max(0, maxDepth - 3) * 2),
  ));
  const level = score >= 70 ? 'high' : score >= 40 ? 'medium' : 'low';
  const suggestions = [];
  if (serverBlocks > 5) suggestions.push('server');
  if (locationBlocks > 20) suggestions.push('location');
  if (regexLocations > 6) suggestions.push('regex');
  if (rewrites > 5) suggestions.push('rewrite');
  if (lines.length > 400) suggestions.push('split');
  if (ifBlocks > 3) suggestions.push('if');

  return { lines: lines.length, directives, serverBlocks, locationBlocks, regexLocations, rewrites, ifBlocks, upstreamBlocks, includeCount, maxDepth, score, level, suggestions };
}

/* ============================== CUSTOM RULES ============================== */

/** 校验并归一外部规则集（团队规范）。 */
export function parseCustomRules(input) {
  let data = input;
  if (typeof input === 'string') {
    try { data = JSON.parse(input); } catch (e) { return { ok: false, error: 'INVALID_JSON', rules: [] }; }
  }
  const list = Array.isArray(data) ? data : data && Array.isArray(data.rules) ? data.rules : null;
  if (!list) return { ok: false, error: 'INVALID_SHAPE', rules: [] };
  const rules = [];
  for (const item of list) {
    if (!item || typeof item.pattern !== 'string' || !item.pattern) continue;
    let re;
    try { re = new RegExp(item.pattern, typeof item.flags === 'string' ? item.flags : 'i'); }
    catch (e) { return { ok: false, error: 'INVALID_REGEX', rules: [] }; }
    rules.push({
      code: String(item.code || 'team.custom'),
      severity: ['error', 'warn', 'info'].indexOf(item.severity) >= 0 ? item.severity : 'warn',
      category: ['syntax', 'deprecated', 'security', 'performance', 'semantics', 'conflict'].indexOf(item.category) >= 0 ? item.category : 'semantics',
      message: String(item.message || item.pattern),
      pattern: item.pattern,
      regex: re,
    });
  }
  return { ok: true, rules };
}

/** 用自定义规则扫描文本，产出与内置问题同构的条目。 */
export function runCustomRules(text, rules) {
  const list = rules || [];
  if (!list.length) return [];
  const lines = String(text ?? '').split('\n');
  const out = [];
  lines.forEach((line, idx) => {
    if (!line.trim() || line.trim().startsWith('#')) return;
    for (const rule of list) {
      rule.regex.lastIndex = 0;
      const m = rule.regex.exec(line);
      if (!m) continue;
      out.push({
        code: rule.code,
        severity: rule.severity,
        category: rule.category,
        line: idx + 1,
        column: (m.index || 0) + 1,
        params: { match: m[0], message: rule.message },
        fix: null,
        custom: true,
      });
    }
  });
  return out;
}