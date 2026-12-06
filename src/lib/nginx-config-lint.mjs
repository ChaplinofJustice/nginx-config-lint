/**
 * Nginx / Apache 配置校验引擎（纯函数，同步，无 DOM、无网络、无 eval）。
 *
 * 设计约束：
 *   - 不执行任何配置文本，只做词法/结构解析 + 规则匹配；
 *   - 输出结构化问题（code + 参数 + 修复示例），文案由调用方按语言本地化；
 *   - 行号一律 1 起；token 保存行/列，便于面板回链到代码位置。
 *
 * 能力边界：静态体检，不是 nginx -t 的替代。不加载上层配置、不展开 include 内容、
 * 不知道模块编译情况（版本由调用方传入，用于判断弃用与兼容）。
 */

/* ============================== 词法解析 ============================== */

/**
 * 把配置文本切成 token 树。
 * @param {string} text
 * @param {'nginx'|'apache'} flavor
 */
export function tokenize(text, flavor) {
  const src = String(text ?? '');
  const root = [];
  const open = [];
  let cur = root;
  let line = 1;
  let column = 1;
  let i = 0;

  const pushWord = (word, l, c) => {
    if (word) cur.push({ type: 'word', value: word, line: l, column: c });
  };

  /** 开启一个块；name/args 由紧随其后的语句头补齐（nginx）或尖括号内容给出（apache）。 */
  const openBlock = (node, l, c) => {
    cur.push(node);
    open.push({ node, parent: cur, line: l, column: c });
    cur = node.children;
  };

  while (i < src.length) {
    const ch = src[i];

    if (ch === '\n') {
      i++;
      line++;
      column = 1;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++;
      column++;
      continue;
    }

    // 多行注释 /* ... */（nginx 本身不支持，但配置文件里常见，需原样跳过以免误解析）
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      column += 2;
      while (i < src.length) {
        if (src[i] === '*' && src[i + 1] === '/') {
          i += 2;
          column += 2;
          break;
        }
        if (src[i] === '\n') { line++; column = 1; }
        else column++;
        i++;
      }
      continue;
    }

    // 单行注释
    if (ch === '#') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }

    // 引号字符串：单双引号均按「反斜杠转义 + 同引号结束」处理
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const startLine = line;
      const startColumn = column;
      let j = i + 1;
      let buf = '';
      let closed = false;
      let rawLine = line;
      while (j < src.length) {
        const c2 = src[j];
        if (c2 === '\\' && j + 1 < src.length) {
          buf += src[j + 1];
          if (src[j + 1] === '\n') rawLine++;
          j += 2;
          continue;
        }
        if (c2 === quote) {
          closed = true;
          j++;
          break;
        }
        if (c2 === '\n') rawLine++;
        buf += c2;
        j++;
      }
      if (!closed) {
        return { ok: false, error: 'UNTERMINATED_QUOTE', line: startLine, column: startColumn };
      }
      cur.push({ type: 'string', value: buf, line: startLine, column: startColumn });
      line = rawLine;
      column = 1;
      i = j;
      continue;
    }

    if (ch === '}') {
      const opened = open.pop();
      if (!opened) return { ok: false, error: 'UNEXPECTED_CLOSE', line, column };
      cur = opened.parent;
      cur.push({ type: 'block-end', line, column });
      i++;
      column++;
      continue;
    }

    if (flavor === 'nginx' && ch === ';') {
      cur.push({ type: 'semicolon', line, column });
      i++;
      column++;
      continue;
    }

    if (flavor === 'nginx' && ch === '{') {
      const node = { type: 'block', name: '', args: [], line, column, children: [], endLine: 0 };
      openBlock(node, line, column);
      i++;
      column++;
      continue;
    }

    if (flavor === 'apache' && ch === '<') {
      const close = src.indexOf('>', i);
      const nl = src.indexOf('\n', i);
      if (close < 0 || (nl >= 0 && nl < close)) {
        return { ok: false, error: 'UNTERMINATED_SECTION', line, column };
      }
      const inner = src.slice(i + 1, close).trim();
      if (inner.startsWith('/')) {
        const name = inner.slice(1).trim();
        const opened = open.pop();
        if (!opened) return { ok: false, error: 'UNEXPECTED_CLOSE', line, column };
        if (opened.node.name.toLowerCase() !== name.toLowerCase()) {
          return { ok: false, error: 'SECTION_MISMATCH', line, column };
        }
        opened.node.endLine = line;
        cur = opened.parent;
        cur.push({ type: 'block-end', line, column });
      } else {
        const parts = inner.split(/\s+/);
        const node = { type: 'block', name: parts[0], args: parts.slice(1), line, column, children: [], endLine: 0 };
        openBlock(node, line, column);
      }
      column += close - i + 1;
      i = close + 1;
      continue;
    }

    const startLine = line;
    const startColumn = column;
    let buf = '';
    while (i < src.length) {
      const c2 = src[i];
      if (c2 === ' ' || c2 === '\t' || c2 === '\r' || c2 === '\n') break;
      if (c2 === '#' && flavor === 'nginx') break;
      if (c2 === '#' && flavor === 'apache' && buf.length === 0) break;
      if (flavor === 'nginx' && (c2 === ';' || c2 === '{' || c2 === '}')) break;
      if (flavor === 'apache' && (c2 === '<' || c2 === '}')) break;
      if (c2 === '\\' && i + 1 < src.length) {
        buf += src[i + 1];
        i += 2;
        column += 2;
        continue;
      }
      buf += c2;
      i++;
      column++;
    }
    pushWord(buf, startLine, startColumn);
  }

  if (open.length) {
    const last = open[open.length - 1];
    return { ok: false, error: 'UNCLOSED_BLOCK', line: last.line, column: last.column };
  }
  return { ok: true, root };
}
/**
 * 把 token 树整理成语句列表（行号、上下文链、token 原文），供规则使用。
 */
export function buildStatements(tokens, flavor) {
  const out = [];
  const ORPHANS = [];
  const BLOCK_HEADS = new Set([
    'http', 'server', 'location', 'if', 'upstream', 'events', 'stream', 'types', 'map', 'geo',
    'limit_except', 'mail', 'split_clients', 'charset_map', 'match', 'zone',
  ]);

  const walk = (nodes, ctx) => {
    let bucket = [];
    const flush = () => {
      if (!bucket.length) return;
      out.push({
        name: String(bucket[0].value),
        args: bucket.slice(1).map((t) => String(t.value)),
        tokens: bucket.slice(),
        first: bucket[0],
        line: bucket[0].line,
        column: bucket[0].column,
        ctx: ctx.slice(),
        isBlock: false,
      });
      bucket = [];
    };

    for (const node of nodes) {
      if (node.type === 'word' || node.type === 'string') {
        bucket.push(node);
      } else if (node.type === 'semicolon' || node.type === 'block-end') {
        flush();
      } else if (node.type === 'block') {
        let headTokens = bucket.slice();
        // 漏分号：上一句没以 ; 结尾，token 直接接到了块头前面
        if (flavor === 'nginx' && headTokens.length >= 3) {
          const blockIdx = headTokens.findIndex((t, idx) => idx > 0 && BLOCK_HEADS.has(String(t.value).toLowerCase()));
          if (blockIdx > 0) {
            const leftover = headTokens.slice(0, blockIdx);
            if (!BLOCK_HEADS.has(String(leftover[0].value).toLowerCase())) {
              ORPHANS.push({ tokens: leftover, line: leftover[0].line, column: leftover[0].column });
            }
            headTokens = headTokens.slice(blockIdx);
          }
        }
        bucket = [];
        if (!node.name && headTokens.length) {
          node.name = String(headTokens[0].value);
          node.args = headTokens.slice(1).map((t) => String(t.value));
        }
        const head = {
          name: headTokens.length ? String(headTokens[0].value) : node.name,
          args: headTokens.length ? headTokens.slice(1).map((t) => String(t.value)) : node.args.slice(),
          tokens: headTokens,
          first: headTokens[0] || null,
          line: (headTokens[0] || node).line,
          column: (headTokens[0] || node).column,
          ctx: ctx.concat([node]),
          isBlock: true,
          block: node,
        };
        out.push(head);
        node.ctxChain = head.ctx;
        walk(node.children, head.ctx);
      }
    }
    flush();
  };

  walk(tokens, []);
  out.orphans = ORPHANS;
  return out;
}

/* ============================== 指令表 ============================== */

const N_CTX = ['http', 'server', 'location', 'if', 'upstream', 'limit_except', 'mail', 'stream'];
const H_CTX = ['http'];
const S_CTX = ['http', 'server'];
const L_CTX = ['http', 'server', 'location', 'if', 'limit_except'];
/** 可以出现在 main（最外层）的指令：main 是 http/events 的「外层」，不是并列层级。 */
const MAIN_CTX = ['main'];
const ANY_CTX = ['main', 'http', 'server', 'location', 'if', 'upstream', 'limit_except', 'mail', 'stream', 'events'];

/**
 * 指令表：ctx 为允许出现的层级（按祖先链判断，nginx 上下文是嵌套包含的）。
 * 只收录常见且高置信的指令；表外指令不报未知指令，避免误伤第三方模块。
 * v 为该指令引入的版本，removed 为被移除的版本（用于版本兼容判断）。
 */
export const NGINX_DIRECTIVES = {
  user: { ctx: ['main'], v: '0' },
  worker_processes: { ctx: ['main'] },
  worker_rlimit_nofile: { ctx: ['main'] },
  worker_rlimit_core: { ctx: ['main'] },
  worker_priority: { ctx: ['main'] },
  worker_cpu_affinity: { ctx: ['main'] },
  worker_shutdown_timeout: { ctx: ['main'], v: '1.11.11' },
  worker_aio_requests: { ctx: ['main'] },
  master_process: { ctx: ['main'] },
  daemon: { ctx: ['main'] },
  pid: { ctx: ['main'] },
  error_log: { ctx: ANY_CTX },
  load_module: { ctx: ['main'] },
  pcre_jit: { ctx: ['main'] },
  thread_pool: { ctx: ['main'] },
  env: { ctx: ['main'] },
  lock_file: { ctx: ['main'] },
  timer_resolution: { ctx: ['main'] },
  events: { ctx: ['main'], block: true, strict: true },
  worker_connections: { ctx: ['events'] },
  multi_accept: { ctx: ['events'] },
  use: { ctx: ['events'] },
  accept_mutex: { ctx: ['events'] },
  accept_mutex_delay: { ctx: ['events'] },
  debug_connection: { ctx: ['events'] },
  http: { ctx: ['main'], block: true, strict: true },
  server: { ctx: ['http', 'stream'], block: true, strict: true },
  server_name: { ctx: ['http', 'server'] },
  listen: { ctx: S_CTX },
  location: { ctx: ['http', 'server', 'location'], block: true, strict: true },
  if: { ctx: L_CTX, block: true, strict: true },
  limit_except: { ctx: ['location'], block: true, strict: true },
  upstream: { ctx: H_CTX, block: true, strict: true },
  server_tokens: { ctx: S_CTX },
  more_set_headers: { ctx: L_CTX },
  log_format: { ctx: H_CTX },
  access_log: { ctx: L_CTX },
  error_page: { ctx: L_CTX },
  charset: { ctx: L_CTX },
  charset_types: { ctx: L_CTX },
  root: { ctx: L_CTX },
  alias: { ctx: ['location'] },
  index: { ctx: L_CTX },
  try_files: { ctx: ['location'] },
  autoindex: { ctx: L_CTX },
  autoindex_exact_size: { ctx: L_CTX },
  autoindex_localtime: { ctx: L_CTX },
  internal: { ctx: ['location'] },
  disable_symlinks: { ctx: S_CTX, v: '1.1.15' },
  recursive_error_pages: { ctx: L_CTX },
  client_max_body_size: { ctx: S_CTX },
  client_body_buffer_size: { ctx: S_CTX },
  client_header_buffer_size: { ctx: S_CTX },
  large_client_header_buffers: { ctx: S_CTX },
  client_body_timeout: { ctx: S_CTX },
  client_header_timeout: { ctx: S_CTX },
  send_timeout: { ctx: S_CTX },
  keepalive_timeout: { ctx: S_CTX },
  keepalive_requests: { ctx: S_CTX },
  keepalive_time: { ctx: S_CTX, v: '1.19.10' },
  lingering_close: { ctx: S_CTX, v: '1.6.0' },
  reset_timedout_connection: { ctx: S_CTX },
  gzip: { ctx: L_CTX },
  gzip_types: { ctx: L_CTX },
  gzip_min_length: { ctx: L_CTX },
  gzip_comp_level: { ctx: L_CTX },
  gzip_vary: { ctx: L_CTX },
  gzip_static: { ctx: L_CTX },
  gzip_proxied: { ctx: L_CTX },
  gzip_disable: { ctx: L_CTX },
  gzip_buffers: { ctx: L_CTX },
  brotli: { ctx: L_CTX },
  brotli_types: { ctx: L_CTX },
  expires: { ctx: L_CTX },
  open_file_cache: { ctx: S_CTX },
  open_file_cache_valid: { ctx: S_CTX },
  open_file_cache_min_uses: { ctx: S_CTX },
  open_file_cache_errors: { ctx: S_CTX },
  sendfile: { ctx: L_CTX },
  tcp_nopush: { ctx: L_CTX },
  tcp_nodelay: { ctx: L_CTX },
  aio: { ctx: S_CTX },
  directio: { ctx: S_CTX },
  output_buffers: { ctx: S_CTX },
  postpone_output: { ctx: S_CTX },
  rewrite: { ctx: ['http', 'server', 'location', 'if'] },
  return: { ctx: L_CTX },
  set: { ctx: ['server', 'if', 'location'] },
  break: { ctx: ['server', 'if', 'location'] },
  if_modified_since: { ctx: L_CTX },
  etag: { ctx: L_CTX },
  add_header: { ctx: L_CTX },
  add_trailer: { ctx: L_CTX, v: '1.13.2' },
  sub_filter: { ctx: L_CTX },
  sub_filter_once: { ctx: L_CTX },
  sub_filter_types: { ctx: L_CTX },
  default_type: { ctx: L_CTX },
  types: { ctx: L_CTX, block: true },
  types_hash_max_size: { ctx: S_CTX },
  types_hash_bucket_size: { ctx: S_CTX },
  include: { ctx: ANY_CTX },
  limit_req: { ctx: L_CTX },
  limit_req_zone: { ctx: H_CTX },
  limit_req_log_level: { ctx: H_CTX },
  limit_req_status: { ctx: H_CTX },
  limit_conn: { ctx: L_CTX },
  limit_conn_zone: { ctx: H_CTX },
  limit_conn_log_level: { ctx: H_CTX },
  limit_conn_status: { ctx: H_CTX },
  limit_rate: { ctx: S_CTX },
  satisfy: { ctx: L_CTX },
  // stream 段同样支持 allow/deny（1.20 起），语义是 TCP 连接白名单
  allow: { ctx: ['http', 'server', 'location', 'limit_except', 'stream'] },
  deny: { ctx: ['http', 'server', 'location', 'limit_except', 'stream'] },
  auth_basic: { ctx: L_CTX },
  auth_basic_user_file: { ctx: L_CTX },
  auth_request: { ctx: L_CTX },
  auth_request_set: { ctx: L_CTX },
  ssl_certificate: { ctx: S_CTX, v: '0.7.14' },
  ssl_certificate_key: { ctx: S_CTX, v: '0.7.14' },
  ssl_protocols: { ctx: S_CTX, v: '0.7.23' },
  ssl_ciphers: { ctx: S_CTX, v: '0.7.34' },
  ssl_prefer_server_ciphers: { ctx: S_CTX },
  ssl_session_cache: { ctx: S_CTX },
  ssl_session_timeout: { ctx: S_CTX },
  ssl_session_tickets: { ctx: S_CTX },
  ssl_stapling: { ctx: S_CTX, v: '1.3.7' },
  ssl_stapling_verify: { ctx: S_CTX, v: '1.3.7' },
  ssl_dhparam: { ctx: S_CTX, v: '0.7.6' },
  ssl_ecdh_curve: { ctx: S_CTX, v: '1.1.0' },
  ssl_trusted_certificate: { ctx: S_CTX, v: '1.3.7' },
  ssl_reject_handshake: { ctx: S_CTX, v: '1.19.4' },
  http2: { ctx: S_CTX, v: '1.25.1' },
  http3: { ctx: S_CTX, v: '1.25.0' },
  quic_retry: { ctx: S_CTX, v: '1.25.0' },
  http2_push: { ctx: L_CTX, v: '1.13.9', removed: '1.25.1' },
  http2_push_preload: { ctx: L_CTX, v: '1.13.9' },
  resolver: { ctx: H_CTX },
  geo: { ctx: H_CTX, block: true, strict: true },
  map: { ctx: H_CTX, block: true, strict: true },
  split_clients: { ctx: H_CTX, block: true, strict: true },
  proxy_pass: { ctx: ['location', 'if'] },
  proxy_http_version: { ctx: ['http', 'server', 'location'], v: '0.7.62' },
  proxy_set_header: { ctx: L_CTX },
  proxy_hide_header: { ctx: L_CTX },
  proxy_pass_header: { ctx: L_CTX },
  proxy_redirect: { ctx: L_CTX },
  proxy_buffering: { ctx: L_CTX },
  proxy_buffers: { ctx: L_CTX },
  proxy_buffer_size: { ctx: L_CTX },
  proxy_busy_buffers_size: { ctx: L_CTX },
  proxy_connect_timeout: { ctx: L_CTX },
  proxy_read_timeout: { ctx: L_CTX },
  proxy_send_timeout: { ctx: L_CTX },
  proxy_next_upstream: { ctx: L_CTX },
  proxy_next_upstream_tries: { ctx: L_CTX },
  proxy_cache: { ctx: L_CTX },
  proxy_cache_path: { ctx: H_CTX },
  proxy_cache_valid: { ctx: L_CTX },
  proxy_cache_bypass: { ctx: L_CTX },
  proxy_no_cache: { ctx: L_CTX },
  proxy_intercept_errors: { ctx: L_CTX },
  proxy_ssl_server_name: { ctx: L_CTX },
  proxy_ssl_verify: { ctx: L_CTX },
  proxy_request_buffering: { ctx: L_CTX },
  proxy_max_temp_file_size: { ctx: L_CTX },
  fastcgi_pass: { ctx: ['location', 'if'] },
  fastcgi_param: { ctx: L_CTX },
  fastcgi_index: { ctx: L_CTX },
  fastcgi_split_path_info: { ctx: L_CTX },
  fastcgi_buffers: { ctx: L_CTX },
  fastcgi_read_timeout: { ctx: L_CTX },
  fastcgi_busy_buffers_size: { ctx: L_CTX },
  fastcgi_cache_path: { ctx: H_CTX },
  uwsgi_pass: { ctx: ['location', 'if'] },
  scgi_pass: { ctx: ['location', 'if'] },
  grpc_pass: { ctx: ['location', 'if'] },
  grpc_set_header: { ctx: L_CTX },
  grpc_read_timeout: { ctx: L_CTX },
  stream: { ctx: ['main'], block: true, strict: true },
  mail: { ctx: ['main'], block: true, strict: true },
  proxy_protocol: { ctx: S_CTX },
  real_ip_header: { ctx: S_CTX },
  set_real_ip_from: { ctx: S_CTX },
  real_ip_recursive: { ctx: S_CTX },
  proxy_protocol_timeout: { ctx: S_CTX },
  stub_status: { ctx: L_CTX, v: '0.7.65' },
  status: { ctx: L_CTX },
  stub_status_extended: { ctx: L_CTX },
  least_conn: { ctx: ['upstream'] },
  ip_hash: { ctx: ['upstream'] },
  hash: { ctx: ['upstream'] },
  keepalive: { ctx: ['upstream'] },
  zone: { ctx: ['upstream', 'server', 'location'] },
  max_fails: { ctx: ['upstream'] },
  fail_timeout: { ctx: ['upstream'] },
  down: { ctx: ['upstream'] },
  backup: { ctx: ['upstream'] },
  weight: { ctx: ['upstream'] },
};

/** 指令表查询：'block' / 'plain' / null（表外）。 */
const DT = {
  lookup(name) {
    const spec = NGINX_DIRECTIVES[name];
    if (!spec) return null;
    return spec.block ? 'block' : 'plain';
  },
};

/* ============================== 版本 ============================== */

/** 版本预设。mainline 视为最新（不做弃用/兼容判断）。 */
export const NGINX_VERSIONS = ['1.18', '1.20', '1.22', '1.24', '1.25', '1.26', '1.27', 'mainline'];

/** 把 '1.25.3' / '1.25' / 'mainline' 解析成可比较的结构。 */
export function parseVersion(text) {
  const raw = String(text || '').trim().toLowerCase();
  if (!raw || raw === 'mainline' || raw === 'latest' || raw === 'any') {
    return { major: 99, minor: 99, patch: 99, mainline: true };
  }
  const m = raw.match(/^(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!m) return { major: 99, minor: 99, patch: 99, mainline: true };
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3] || 0), mainline: false };
}

/** a >= b */
export function versionAtLeast(a, b) {
  if (a.major !== b.major) return a.major > b.major;
  if (a.minor !== b.minor) return a.minor > b.minor;
  return a.patch >= b.patch;
}

/* ============================== 规则元数据 ============================== */

/**
 * 检测项元数据。severity：error / warn / info；category：syntax | deprecated |
 * security | performance | semantics | conflict。
 */
export const RULE_META = {
  'syntax.unexpected-close': { severity: 'error', category: 'syntax' },
  'syntax.unclosed-block': { severity: 'error', category: 'syntax' },
  'syntax.unterminated-quote': { severity: 'error', category: 'syntax' },
  'syntax.section-mismatch': { severity: 'error', category: 'syntax' },
  'syntax.unterminated-section': { severity: 'error', category: 'syntax' },
  'syntax.missing-semicolon': { severity: 'error', category: 'syntax' },
  'syntax.unknown-statement': { severity: 'error', category: 'syntax' },
  'syntax.unknown-directive': { severity: 'error', category: 'syntax' },
  'syntax.wrong-context': { severity: 'error', category: 'syntax' },
  'syntax.missing-arg': { severity: 'error', category: 'syntax' },
  'syntax.missing-block': { severity: 'error', category: 'syntax' },
  'syntax.unexpected-block': { severity: 'error', category: 'syntax' },
  'syntax.invalid-value': { severity: 'error', category: 'syntax' },
  'syntax.bad-server-name': { severity: 'warn', category: 'syntax' },
  'syntax.server-name-comma': { severity: 'error', category: 'syntax' },
  'syntax.duplicate-listen': { severity: 'warn', category: 'conflict' },
  'syntax.duplicate-server-name': { severity: 'warn', category: 'conflict' },
  'syntax.no-server-block': { severity: 'warn', category: 'syntax' },

  'deprecated.http2-listen': { severity: 'warn', category: 'deprecated' },
  'deprecated.ssl-on': { severity: 'warn', category: 'deprecated' },
  'deprecated.http2-idle-timeout': { severity: 'warn', category: 'deprecated' },
  'deprecated.http2-push': { severity: 'warn', category: 'deprecated' },
  'deprecated.ssl-dhparam-1024': { severity: 'warn', category: 'deprecated' },
  'deprecated.apache-ssl-off': { severity: 'warn', category: 'deprecated' },
  'deprecated.apache-ssl-cipher': { severity: 'warn', category: 'deprecated' },
  'deprecated.apache-ssl-have-certs': { severity: 'warn', category: 'deprecated' },
  'deprecated.apache-ssl-protocol-all': { severity: 'error', category: 'deprecated' },
  'deprecated.apache-allow-from': { severity: 'error', category: 'deprecated' },
  'deprecated.version-too-old': { severity: 'error', category: 'deprecated' },
  'deprecated.version-not-yet': { severity: 'warn', category: 'deprecated' },

  'security.autoindex-on': { severity: 'warn', category: 'security' },
  'security.missing-hsts': { severity: 'warn', category: 'security' },
  'security.add-header-without-always': { severity: 'warn', category: 'security' },
  'security.add-header-inherit': { severity: 'warn', category: 'security' },
  'security.ssl-protocols-weak': { severity: 'error', category: 'security' },
  'security.ssl-protocols-unset': { severity: 'info', category: 'security' },
  'security.ssl-ciphers-weak': { severity: 'error', category: 'security' },
  'security.ssl-ciphers-high-3des': { severity: 'info', category: 'security' },
  'security.server-tokens-on': { severity: 'warn', category: 'security' },
  'security.server-tokens-default': { severity: 'warn', category: 'security' },
  'security.server-tokens-full': { severity: 'warn', category: 'security' },
  'security.proxy-set-header-authorization': { severity: 'info', category: 'security' },
  'security.deny-all-except': { severity: 'warn', category: 'security' },
  'security.alias-traversal': { severity: 'error', category: 'security' },
  'security.stub-status-open': { severity: 'warn', category: 'security' },
  'security.hidden-file-exposed': { severity: 'warn', category: 'security' },
  'security.apache-options-indexes': { severity: 'warn', category: 'security' },
  'security.apache-follow-symlinks': { severity: 'info', category: 'security' },
  'security.apache-server-signature': { severity: 'warn', category: 'security' },
  'security.apache-no-override': { severity: 'info', category: 'security' },
  'security.apache-require-all-granted': { severity: 'warn', category: 'security' },
  'security.apache-missing-hsts': { severity: 'warn', category: 'security' },
  'security.root-in-user-path': { severity: 'warn', category: 'security' },
  'security.svn-git-exposed': { severity: 'warn', category: 'security' },
  'security.stream-no-acl': { severity: 'warn', category: 'security' },

  'performance.gzip-missing': { severity: 'info', category: 'performance' },
  'performance.sendfile-missing': { severity: 'info', category: 'performance' },
  'performance.proxy-http-version': { severity: 'info', category: 'performance' },
  'performance.worker-connections-low': { severity: 'info', category: 'performance' },
  'performance.client-max-body-size-default': { severity: 'info', category: 'performance' },
  'performance.missing-cache-expires': { severity: 'info', category: 'performance' },
  'performance.static-cache-missing': { severity: 'info', category: 'performance' },
  'performance.tcp-nopush-wrong': { severity: 'info', category: 'performance' },
  'performance.apache-keepalive-off': { severity: 'info', category: 'performance' },
  'performance.apache-no-compression': { severity: 'info', category: 'performance' },
  'performance.apache-no-expires': { severity: 'info', category: 'performance' },
  'performance.open-file-cache-missing': { severity: 'info', category: 'performance' },
  'performance.access-log-missing': { severity: 'warn', category: 'performance' },

  'semantics.proxy-pass-trailing-slash': { severity: 'warn', category: 'semantics' },
  'semantics.proxy-pass-uri-ignored': { severity: 'warn', category: 'semantics' },
  'semantics.rewrite-in-location-missing-flag': { severity: 'warn', category: 'semantics' },
  'semantics.if-is-evil': { severity: 'info', category: 'semantics' },
  'semantics.add-header-in-if': { severity: 'warn', category: 'semantics' },
  'semantics.alias-trailing-slash': { severity: 'warn', category: 'semantics' },
  'semantics.alias-regex-location': { severity: 'warn', category: 'semantics' },
  'semantics.root-location-mismatch': { severity: 'info', category: 'semantics' },
  'semantics.location-order': { severity: 'info', category: 'semantics' },
  'semantics.location-regex-vs-prefix': { severity: 'info', category: 'semantics' },
  'semantics.try-files-missing': { severity: 'info', category: 'semantics' },
  'semantics.default-server-missing': { severity: 'info', category: 'semantics' },
  'semantics.rewrite-last-in-location': { severity: 'info', category: 'semantics' },
  'semantics.rewrite-loop-risk': { severity: 'warn', category: 'semantics' },
  'semantics.apache-rewrite-no-l': { severity: 'warn', category: 'semantics' },
  'semantics.apache-redirect-without-l': { severity: 'info', category: 'semantics' },
  'semantics.include-unresolved': { severity: 'info', category: 'semantics' },

  'conflict.duplicate-block': { severity: 'info', category: 'conflict' },
  'conflict.template-servers': { severity: 'info', category: 'conflict' },
};

/** 缺失型问题：没有「错误写法」，只有「建议加上」。 */
export const MISSING_KIND = new Set([
  'security.missing-hsts',
  'security.server-tokens-default',
  'security.ssl-protocols-unset',
  'performance.gzip-missing',
  'performance.sendfile-missing',
  'performance.missing-cache-expires',
  'performance.open-file-cache-missing',
  'performance.access-log-missing',
  'performance.proxy-http-version',
  'conflict.template-servers',
  'semantics.include-unresolved',
  'syntax.no-server-block',
]);

export const SEVERITY_ORDER = { error: 0, warn: 1, info: 2 };
/** issue.severity 的合法取值（与 scoreOf 权重表、UI 徽章色映射一致）。
 *  add() 的 severityOverride 第四参必须收敛到本集合，未知值回落到规则默认 severity。 */
export const SEVERITY_WHITELIST = new Set(['error', 'warn', 'info']);
export const CATEGORIES = ['syntax', 'deprecated', 'security', 'performance', 'semantics', 'conflict'];

/* ============================== 修复示例 ============================== */

/** 每条规则的「错误写法 → 正确写法」，页面按代码块渲染；无示例的规则不展示对比。 */
export const FIX_SAMPLES = {
  "security.autoindex-on": { bad: "autoindex on;", good: "autoindex off;\n# 确需目录列表时：\nauth_basic \"Only for ops\";\nauth_basic_user_file /etc/nginx/.htpasswd;" },
  "security.missing-hsts": { bad: "# 只有证书，没有 HSTS", good: "add_header Strict-Transport-Security \"max-age=31536000; includeSubDomains\" always;" },
  "security.add-header-without-always": { bad: "add_header Strict-Transport-Security \"max-age=31536000\";", good: "add_header Strict-Transport-Security \"max-age=31536000\" always;" },
  "security.add-header-inherit": { bad: "server {\n  add_header X-Frame-Options DENY always;\n  add_header X-Content-Type-Options nosniff always;\n  location /api/ {\n    add_header Cache-Control no-store;\n  }\n}", good: "server {\n  add_header X-Frame-Options DENY always;\n  add_header X-Content-Type-Options nosniff always;\n  add_header Cache-Control no-store always;\n  location /api/ {\n    proxy_pass http://backend;\n  }\n}\n# 或在 location 里补齐 server 级的全部响应头" },
  "security.alias-traversal": { bad: "location /static {\n  alias /var/www/static/;\n}", good: "location /static/ {\n  alias /var/www/static/;\n}" },
  "security.stub-status-open": { bad: "location /nginx_status {\n  stub_status;\n}", good: "location /nginx_status {\n  stub_status;\n  allow 10.0.0.0/8;\n  deny all;\n}" },
  "security.hidden-file-exposed": { bad: "root /var/www/html;", good: "location ~ /\\.(?!well-known/)[^/]+ {\n  deny all;\n}" },
  "security.svn-git-exposed": { bad: "location ~ /\\.git/ { }", good: "location ~ /\\.git/ {\n  deny all;\n}" },
  "security.server-tokens-on": { bad: "server_tokens on;", good: "server_tokens off;" },
  "security.server-tokens-default": { bad: "# 未设置，默认 on", good: "server_tokens off;" },
  "security.ssl-protocols-weak": { bad: "ssl_protocols TLSv1 TLSv1.1 TLSv1.2;", good: "ssl_protocols TLSv1.2 TLSv1.3;" },
  "security.ssl-protocols-unset": { bad: "# （本文件里没有生效的 ssl_protocols）", good: "# 在 http 块统一写一次，全局生效\nssl_protocols TLSv1.2 TLSv1.3;" },
  "security.ssl-ciphers-weak": { bad: "ssl_ciphers HIGH:RC4:3DES;", good: "ssl_ciphers ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256;" },
  "security.deny-all-except": { bad: "deny all;\nallow 10.0.0.0/8;", good: "allow 10.0.0.0/8;\ndeny all;" },
  "security.proxy-set-header-authorization": { bad: "proxy_set_header Host $http_host;", good: "proxy_set_header Host $host;" },
  "security.apache-options-indexes": { bad: "Options Indexes FollowSymLinks", good: "Options -Indexes +FollowSymLinks" },
  "security.apache-missing-hsts": { bad: "# 只有 SSLEngine on", good: "Header always set Strict-Transport-Security \"max-age=31536000\"" },
  "performance.gzip-missing": { bad: "# http 块里没有 gzip", good: "gzip on;\ngzip_types text/css application/javascript application/json image/svg+xml;\ngzip_comp_level 5;" },
  "performance.sendfile-missing": { bad: "# 未设置", good: "sendfile on;\ntcp_nopush on;" },
  "performance.proxy-http-version": { bad: "location /api/ {\n  proxy_pass http://backend;\n}", good: "location /api/ {\n  proxy_pass http://backend;\n  proxy_http_version 1.1;\n  proxy_set_header Connection \"\";\n}" },
  "performance.missing-cache-expires": { bad: "# 没有 expires", good: "expires 1h;" },
  "performance.static-cache-missing": { bad: "location ~* \\.(css|js|png)$ {\n  root /var/www;\n}", good: "location ~* \\.(css|js|png|jpg|woff2)$ {\n  root /var/www;\n  expires 30d;\n  add_header Cache-Control \"public, immutable\" always;\n}" },
  "performance.open-file-cache-missing": { bad: "# 未设置", good: "open_file_cache max=2000 inactive=60s;\nopen_file_cache_valid 60s;\nopen_file_cache_min_uses 2;\nopen_file_cache_errors on;" },
  "performance.tcp-nopush-wrong": { bad: "sendfile on;\ntcp_nopush off;", good: "sendfile on;\ntcp_nopush on;" },
  "performance.apache-no-compression": { bad: "# 未启用压缩", good: "AddOutputFilterByType DEFLATE text/html text/css application/javascript" },
  "performance.apache-no-expires": { bad: "# 没有缓存头", good: "ExpiresActive On\nExpiresByType text/css \"access plus 30 days\"" },
  "performance.worker-connections-low": { bad: "worker_connections 512;", good: "worker_connections 10240;" },
  "performance.client-max-body-size-default": { bad: "client_max_body_size 1m;", good: "client_max_body_size 32m;" },
  "semantics.proxy-pass-trailing-slash": { bad: "location /api/ {\n  proxy_pass http://backend/v1;\n}", good: "location /api/ {\n  proxy_pass http://backend/v1/;\n}\n# 透传写法：proxy_pass http://backend;" },
  "semantics.proxy-pass-uri-ignored": { bad: "location ~ \\.php$ {\n  proxy_pass http://backend/app;\n}", good: "location ~ \\.php$ {\n  proxy_pass http://backend;\n}" },
  "semantics.rewrite-in-location-missing-flag": { bad: "location /a/ {\n  rewrite ^/a/(.*)$ /$1;\n}", good: "location /a/ {\n  rewrite ^/a/(.*)$ /$1 break;\n}" },
  "semantics.rewrite-last-in-location": { bad: "location /a/ {\n  rewrite ^/a/(.*)$ /b/$1 last;\n}", good: "location /a/ {\n  rewrite ^/a/(.*)$ /b/$1 break;\n}" },
  "semantics.if-is-evil": { bad: "if ($request_method = POST) {\n  return 405;\n}", good: "limit_except GET {\n  deny all;\n}" },
  "semantics.alias-trailing-slash": { bad: "location /img/ {\n  alias /var/www/img;\n}", good: "location /img/ {\n  alias /var/www/img/;\n}" },
  "semantics.alias-regex-location": { bad: "location ~ \\.jpg$ {\n  alias /var/www/static/;\n}", good: "location /img/ {\n  alias /var/www/static/;\n}" },
  "semantics.default-server-missing": { bad: "server {\n  listen 80;\n  server_name a.com;\n}", good: "server {\n  listen 80 default_server;\n  server_name _;\n  return 444;\n}" },
  "semantics.location-order": { bad: "location /admin/ { deny all; }\nlocation ~ \\.php$ { fastcgi_pass x; }", good: "location ~ \\.php$ { fastcgi_pass x; }\nlocation /admin/ { deny all; }" },
  "semantics.location-regex-vs-prefix": { bad: "location /static/ { expires 30d; }\nlocation ~ \\.(css|js)$ { root /var/www; }", good: "location ^~ /static/ { expires 30d; }" },
  "deprecated.http2-listen": { bad: "listen 443 ssl http2;", good: "listen 443 ssl;\nhttp2 on;" },
  "deprecated.ssl-on": { bad: "listen 443 ssl on;", good: "listen 443 ssl;" },
  "deprecated.http2-push": { bad: "http2_push /style.css;", good: "# nginx 1.25.1 已移除 HTTP/2 Push，改用 103 Early Hints 或 preload" },
  "deprecated.apache-ssl-protocol-all": { bad: "SSLProtocol all -SSLv2", good: "SSLProtocol -all +TLSv1.2 +TLSv1.3" },
  "deprecated.version-not-yet": { bad: "http2 on;  # nginx 1.20", good: "# nginx 1.25.1+ 才支持 http2 指令；旧版本用 listen 443 ssl http2;" },
};

/* ============================== 主入口 ============================== */

/**
 * @param {string} text 配置原文
 * @param {{
 *   flavor?: 'nginx'|'apache',
 *   version?: string,
 *   disabledRules?: string[],
 *   ignoreDirectives?: boolean,
 *   customRules?: Array<object>,
 * }} [options]
 */
export function lintConfig(text, options = {}) {
  const flavor = options.flavor === 'apache' ? 'apache' : 'nginx';
  const src = String(text ?? '');
  const lines = src.split('\n').length;
  const version = parseVersion(options.version || 'mainline');
  const disabled = new Set((options.disabledRules || []).map(String));
  const versionLabel = options.version || 'mainline';

  if (!src.trim()) {
    return {
      ok: false,
      flavor,
      version: versionLabel,
      stats: { lines: 0, directives: 0, servers: 0, locations: 0 },
      issues: [],
      summary: { error: 0, warn: 0, info: 0, total: 0 },
      score: { security: 100, performance: 100, conformance: 100, overall: 100, grade: 'A' },
      empty: true,
    };
  }

  const lexed = tokenize(src, flavor);
  const issues = [];
  const seen = new Set();
  // 注释式忽略（# nginx-lint-disable / -next-line），由外部解析后传入
  const ignore = options.ignoreInfo || null;
  const add = (code, token, params = {}, severityOverride) => {
    const meta = RULE_META[code];
    if (!meta || disabled.has(code)) return;
    // severityOverride 白名单收敛：未知严重度会静默计 0 分（scoreOf fail-open）
    // 或渲染无色徽章；传错时回落到规则默认 severity，至少计分正确。
    const sev = SEVERITY_WHITELIST.has(severityOverride) ? severityOverride : meta.severity;
    const line = token && token.line ? token.line : 1;
    const column = token && token.column ? token.column : 1;
    if (ignore) {
      if (ignore.wholeFile) return;
      if (ignore.lines.has(line)) return;
      const ruleSet = ignore.rules.get(line);
      if (ruleSet && (ruleSet.has(String(code).toLowerCase()) || ruleSet.has(String(code).split('.')[0].toLowerCase()))) return;
    }
    const dedupe = code + ':' + line + ':' + column + ':' + JSON.stringify(params);
    if (seen.has(dedupe)) return;
    seen.add(dedupe);
      // 附上「该行真实原文」，让面板能区分「你的写法」与「示例写法」
      const rawLines = src.split('\n');
      const anchorLine = Number(line) || 1;
      const original = MISSING_KIND.has(code) ? '' : (rawLines[anchorLine - 1] || '').trim();
      issues.push({
        code,
        severity: sev,
      category: meta.category,
      line,
      column,
      params,
      original,
      fix: FIX_SAMPLES[code] || null,
    });
  };

  let statements = [];
  let fatal = false;
  if (!lexed.ok) {
    add('syntax.' + lexed.error.toLowerCase().replace(/_/g, '-'), { line: lexed.line, column: lexed.column }, {});
    fatal = true;
  } else {
    statements = buildStatements(lexed.root, flavor);
    for (const orphan of statements.orphans || []) {
      add('syntax.missing-semicolon', orphan, { directive: String(orphan.tokens[0].value) });
    }
    if (flavor === 'nginx') checkNginx(statements, add, { version, versionLabel, srcText: src });
    else checkApache(statements, add, { version, versionLabel });
  }

  // 团队自定义规则（正则逐行匹配），与内置问题合并后统一排序
  if (Array.isArray(options.customRules) && options.customRules.length) {
    const custom = runCustomRuleList(src, options.customRules);
    for (const it of custom) {
      if (disabled.has(it.code)) continue;
      if (ignore && (ignore.wholeFile || ignore.lines.has(it.line))) continue;
      const ruleSet = ignore && ignore.rules.get(it.line);
      if (ruleSet && (ruleSet.has(String(it.code).toLowerCase()) || ruleSet.has(String(it.code).split('.')[0].toLowerCase()))) continue;
      issues.push(it);
    }
  }

  return finish(flavor, lines, statements, issues, { fatal, version: versionLabel });
}

/** 用外部规则集扫全文；规则结构由 parseCustomRules 归一。 */
function runCustomRuleList(text, rules) {
  const out = [];
  const rows = String(text ?? '').split('\n');
  rows.forEach((row, idx) => {
    if (!row.trim() || row.trim().startsWith('#')) return;
    for (const rule of rules) {
      if (!rule || !rule.regex) continue;
      rule.regex.lastIndex = 0;
      const m = rule.regex.exec(row);
      if (!m) continue;
      out.push({
        code: String(rule.code || 'team.custom'),
        severity: rule.severity || 'warn',
        category: rule.category || 'semantics',
        line: idx + 1,
        column: (m.index || 0) + 1,
        params: { match: m[0], message: rule.message || rule.pattern || '' },
        fix: null,
        custom: true,
      });
    }
  });
  return out;
}

function finish(flavor, lines, statements, issues, extra = {}) {
  const summary = { error: 0, warn: 0, info: 0, total: 0 };
  for (const it of issues) {
    summary[it.severity] = (summary[it.severity] || 0) + 1;
    summary.total++;
  }
  issues.sort((a, b) => a.line - b.line || SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const servers = statements.filter((s) => s.isBlock && String(s.name).toLowerCase() === 'server').length;
  const locations = statements.filter((s) => s.isBlock && String(s.name).toLowerCase() === 'location').length;
  return {
    ok: !extra.fatal && summary.error === 0,
    flavor,
    version: extra.version || 'mainline',
    stats: { lines, directives: statements.length, servers, locations },
    issues,
    summary,
    score: scoreOf(issues),
  };
}

/* ============================== 评分 ============================== */

/**
 * 三维评分：安全 / 性能 / 规范，每类按严重度扣分，满分 100。
 * 只扣本维度的问题，避免一个问题把三个维度一起拉低。
 */
export function scoreOf(issues) {
  const penalty = { security: 0, performance: 0, conformance: 0 };
  const weight = { error: 14, warn: 7, info: 3 };
  for (const it of issues) {
    const w = weight[it.severity] || 0;
    if (it.category === 'security') penalty.security += w;
    else if (it.category === 'performance') penalty.performance += w;
    else penalty.conformance += w;
  }
  const clamp = (v) => Math.max(0, Math.min(100, 100 - v));
  const security = clamp(penalty.security);
  const performance = clamp(penalty.performance);
  const conformance = clamp(penalty.conformance);
  const overall = Math.round(security * 0.4 + performance * 0.25 + conformance * 0.35);
  return { security, performance, conformance, overall, grade: gradeOf(overall) };
}

export function gradeOf(v) {
  if (v >= 90) return 'A';
  if (v >= 75) return 'B';
  if (v >= 60) return 'C';
  if (v >= 40) return 'D';
  return 'E';
}

/* ============================== 上下文工具 ============================== */

function contextOf(stmt) {
  const chain = stmt.ctx.map((s) => String(s.name).toLowerCase()).filter(Boolean);
  if (!chain.length) return ['main'];
  return chain;
}

/** 上下文集合展开：链上任一层命中即视为允许（nginx 上下文是嵌套包含的）。 */
function ctxIn(spec, chain) {
  const allowed = Array.isArray(spec) ? spec : String(spec).split('|');
  for (let i = chain.length - 1; i >= 0; i--) if (allowed.includes(chain[i])) return true;
  return false;
}

/** 块头的直接父级必须落在允许集合里。 */
const PARENT_OF = {
  events: ['main'],
  http: ['main'],
  stream: ['main'],
  mail: ['main'],
  server: ['http', 'stream'],
  location: ['server', 'location'],
  upstream: ['http', 'stream'],
  if: ['server', 'location'],
  limit_except: ['location'],
};

function parentOk(lower, chain) {
  const allowed = PARENT_OF[lower];
  if (!allowed) return true;
  if (allowed.includes('main') && chain.length === 1) return true;
  const parent = chain.length > 1 ? chain[chain.length - 2] : 'main';
  return allowed.includes(parent);
}

/** 语句的直接父块。 */
function parentBlock(stmt) {
  return stmt.ctx.length ? stmt.ctx[stmt.ctx.length - 1] : null;
}

/** 读取块内的直接指令（不进入子块），保留 token 便于定位。 */
function directivesOf(block) {
  if (!block || !block.children) return [];
  const out = [];
  let bucket = [];
  for (const c of block.children) {
    if (c.type === 'word' || c.type === 'string') bucket.push(c);
    else if (c.type === 'semicolon') {
      if (bucket.length) out.push({ name: String(bucket[0].value), args: bucket.slice(1).map((t) => String(t.value)), tokens: bucket });
      bucket = [];
    } else if (c.type === 'block') {
      bucket = [];
    }
  }
  return out;
}

/** 块内是否直接出现某几条指令之一。 */
function blockHasDirective(block, names) {
  if (!block) return false;
  for (const d of directivesOf(block)) if (names.includes(d.name.toLowerCase())) return true;
  return false;
}

/** 块内是否有访问限制指令。 */
function locationHasAccessRestriction(block) {
  if (!block) return false;
  for (const d of directivesOf(block)) {
    const n = d.name.toLowerCase();
    if (n === 'allow' || n === 'deny' || n === 'auth_basic' || n === 'auth_request') return true;
  }
  return false;
}

/**
 * 取一个 server 块里所有 listen 的端口（忽略地址前缀与参数）。
 * 没写 listen 时 nginx 默认 80，由调用方兜底。
 */
function serverListenPorts(block) {
  if (!block || !block.children) return null;
  const ports = [];
  for (const d of directivesOf(block)) {
    if (d.name.toLowerCase() !== 'listen') continue;
    const v = String(d.args[0] || '');
    const m = v.match(/(?:^|:)(\d+)$/);
    const p = m ? m[1] : /^\d+$/.test(v) ? v : '';
    if (p && ports.indexOf(p) < 0) ports.push(p);
    if (!p && ports.indexOf('80') < 0) ports.push('80');
  }
  return ports.length ? ports : null;
}

/** 取语句所在 server 块的起始行（用于按 server 去重统计）。 */
function centerKey(stmt) {
  const chain = stmt.ctx || [];
  for (let i = chain.length - 1; i >= 0; i--) {
    if (String(chain[i].name).toLowerCase() === 'server') return String(chain[i].line);
  }
  return '0';
}

function firstTokenOf(statements, name, contains) {
  const hit = statements.find((s) => s.name === name && (!contains || s.args.join(' ').includes(contains)));
  if (hit) return { line: hit.line, column: hit.column };
  return statements.length ? { line: statements[0].line, column: statements[0].column } : { line: 1, column: 1 };
}

/* ============================== Nginx 检查 ============================== */

const ZERO_ARG = new Set(['if', 'break', 'stub_status', 'status', 'ip_hash', 'least_conn']);

/** 在 stream 段里语义不同、不能套用 HTTP 上下文表的同名指令。 */
const STREAM_SAME_NAME = new Set(['proxy_pass', 'listen', 'server', 'proxy_connect_timeout', 'proxy_timeout', 'proxy_buffer_size', 'proxy_protocol', 'preread_buffer_size', 'preread_timeout']);
const STATIC_EXTENSIONS = ['css', 'js', 'mjs', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'ico', 'woff', 'woff2', 'ttf', 'eot', 'mp4', 'webm'];
const STATIC_HINTS = ['static', 'assets', 'images', 'fonts', 'media', 'upload'];

/** 判断 location 匹配串是否指向静态资源（扩展名或常见目录名）。 */
function looksLikeStaticLocation(pattern) {
  const raw = String(pattern || '').toLowerCase();
  let flat = raw;
  if (flat[0] === '=' || flat[0] === '^' || flat[0] === '~' || flat[0] === '*') flat = flat.slice(1);
  if (flat[0] === '^' || flat[0] === '~' || flat[0] === '*') flat = flat.slice(1);
  flat = flat.split('$').join('').split('^').join('');
  const bs = String.fromCharCode(92);
  flat = flat.split(bs).join('');
  for (const ext of STATIC_EXTENSIONS) {
    if (flat.indexOf('.' + ext) >= 0) return true;
    if (flat.indexOf('|' + ext) >= 0) return true;
  }
  for (const hint of STATIC_HINTS) {
    if (flat.indexOf(hint) >= 0) return true;
  }
  return false;
}

/** 找到被注释掉的 access_log 行号（1 起）；找不到返回 0。 */
function findCommentedAccessLog(text) {
  const lines = String(text || '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*#\s*access_log\s/.test(lines[i])) return i + 1;
  }
  return 0;
}

function checkNginx(statements, add, env) {
  const srcText = env.srcText || '';
  /** 同一类「重复出现」的高频提示，收集后聚合上报。 */
  const high3desHits = [];
  const version = env.version;
  const versionLabel = env.versionLabel;
  const seenServerName = new Map();
  const httpHas = new Set();
  // http 级 HSTS（直接写在 http 块里的），全体 server 可继承
  let httpLevelHstsFlag = false;
  // http 级的 add_header 头名（供 server 内的 location 继承检测）
  const httpLevelHeaders = [];
  let serverCount = 0;
  const serverBlocks = [];

  for (const stmt of statements) {
    const name = String(stmt.name || '');
    const lower = name.toLowerCase();
    const chain = contextOf(stmt);
    if (chain.length === 1 && chain[0] !== 'main') chain.unshift('main');

    if (PARENT_OF[lower] && stmt.isBlock && !parentOk(lower, chain)) {
      const parent = chain.length > 1 ? chain[chain.length - 2] : 'main';
      add('syntax.wrong-context', stmt, { directive: name, context: parent });
    }

    const spec = NGINX_DIRECTIVES[lower];
    if (spec) {
      const own = chain[chain.length - 1] || 'main';
      const ctxChain = stmt.isBlock && spec.strict ? chain.slice(0, -1) : chain;
      // 块头的层级问题统一由上面的 PARENT_OF 判定（报一次即可），这里只校验普通指令；
      // 避免同一个 server/location 块被报两条互相矛盾的「错误上下文」。
      // upstream 里的 server 是「上游成员声明」，属于普通指令，不是 server 块
      const inUpstream = lower === 'server' && chain.indexOf('upstream') >= 0;
      const structural = stmt.isBlock && PARENT_OF[lower] && !inUpstream;
      // stream 段里这些指令语义不同（proxy_pass 是 TCP 转发、listen 是 TCP 端口），不套 HTTP 上下文表
      const streamDifferent = chain.indexOf('stream') >= 0 && STREAM_SAME_NAME.has(lower);
      if (!structural && !streamDifferent && !ctxIn(spec.ctx, ctxChain)) {
        add('syntax.wrong-context', stmt, { directive: name, context: own });
      }
      // upstream > server 是成员声明（不写花括号）；server 块的形态只在 http/stream 下才要求
      const serverAsMember = lower === 'server' && chain.indexOf('upstream') >= 0;
      if (spec.block && !stmt.isBlock && !serverAsMember) add('syntax.missing-block', stmt, { directive: name });
      if (!spec.block && stmt.isBlock) add('syntax.unexpected-block', stmt, { directive: name });
      if (!spec.block && !stmt.isBlock && stmt.args.length === 0 && !ZERO_ARG.has(lower)) {
        add('syntax.missing-arg', stmt, { directive: name });
      }
      // 版本兼容：配置用到当前版本还没引入的指令
      if (spec.v && spec.v !== '0' && !version.mainline) {
        if (!versionAtLeast(version, parseVersion(spec.v))) {
          add('deprecated.version-not-yet', stmt, { directive: name, since: spec.v, version: versionLabel });
        }
      }
      // 版本兼容：配置用到当前版本已移除的指令
      if (spec.removed && !version.mainline && versionAtLeast(version, parseVersion(spec.removed))) {
        add('deprecated.version-too-old', stmt, { directive: name, removed: spec.removed, version: versionLabel });
      }
    }

    // ---- listen / server_name ----
    if (lower === 'listen') {
      const value = stmt.args.join(' ');
      if (!stmt.args.length) add('syntax.missing-arg', stmt, { directive: name });
      // 弃用判定必须跟着版本走：
      //   listen ... http2 在 1.25.1 起才弃用；1.20 上它还是「唯一写法」，改了反而会起不来。
      //   ssl on 在 1.15.0 起弃用。
      const http2Needs = parseVersion('1.25.1');
      const sslOnNeeds = parseVersion('1.15.0');
      if (/\bhttp2\b/.test(value) && (version.mainline || versionAtLeast(version, http2Needs))) {
        add('deprecated.http2-listen', stmt, { directive: name, since: '1.25.1' });
      }
      if (/\bssl\s+on\b/.test(value) && (version.mainline || versionAtLeast(version, sslOnNeeds))) {
        add('deprecated.ssl-on', stmt, { directive: name, since: '1.15.0' });
      }
    }
    if (lower === 'server_name' && chain[chain.length - 1] === 'server') {
      // nginx 的 server_name 只在「同一 监听地址:端口」内才谈得上冲突；
      // 同一域名挂在不同端口上是完全合法的（这台机器就大量这么用）。
      const ports = serverListenPorts(parentBlock(stmt)) || ['80'];
      for (const arg of stmt.args) {
        const key = arg.toLowerCase();
        if (key === '_' || key.startsWith('~') || key.startsWith('*.')) continue;
        for (const port of ports) {
          const sig = port + '|' + key;
          if (seenServerName.has(sig)) {
            add('syntax.duplicate-server-name', stmt, { serverName: arg, port });
          } else {
            seenServerName.set(sig, stmt);
          }
        }
        if (/^https?:\/\//.test(arg)) add('syntax.bad-server-name', stmt, { serverName: arg });
        // nginx 按空格分词：写了逗号的名字会变成 "a.com,"，永远匹配不到
        if (arg.indexOf(',') >= 0) add('syntax.server-name-comma', stmt, { serverName: arg });
      }
    }

    // 这两个指令本身只存在于特定版本区间，同样按版本收敛
    if (lower === 'http2_idle_timeout' && (version.mainline || versionAtLeast(version, parseVersion('1.19.7')))) {
      add('deprecated.http2-idle-timeout', stmt, { directive: name, since: '1.19.7' });
    }
    if (lower === 'http2_push') add('deprecated.http2-push', stmt, { since: '1.25.1' });

    // ---- 安全 ----
    if (lower === 'autoindex' && stmt.args[0] === 'on') add('security.autoindex-on', stmt, {});
    if (lower === 'server_tokens') {
      if (stmt.args[0] === 'on') add('security.server-tokens-on', stmt, {});
      else if (stmt.args[0] === 'off') httpHas.add('server_tokens_off');
    }
    if (lower === 'ssl_protocols') {
      httpHas.add('ssl_protocols');
      const bad = stmt.args.filter((a) => /^(sslv2|sslv3|tlsv1|tlsv1\.0|tlsv1\.1)$/i.test(a));
      if (bad.length) add('security.ssl-protocols-weak', stmt, { protocols: bad.join(' ') });
    }
    if (lower === 'ssl_ciphers') {
      // 只清理「未被 ! 排除」的弱算法；HIGH:!aNULL:!MD5 这种写法是安全的
      const weak = String(stmt.args.join(' '))
        .split(':')
        .map((t) => t.trim())
        .filter((t) => t && t[0] !== '!' && t[0] !== '-')
        .filter((t) => /^(3DES|DES-CBC3|DES|RC4|NULL|aNULL|eNULL|EXPORT|MD5|LOW|DSS|IDEA|SEED)$/i.test(t));
      if (weak.length) add('security.ssl-ciphers-weak', stmt, { ciphers: weak.join(' ') });
      // HIGH 是包含式别名：在 OpenSSL 1.1.1 之前它也把 168 位 DES-CBC3-SHA（3DES，SWEET32）算进去。
      // 只有当 3DES 没被显式排除时才提示，级别为 info。
      const tokens = String(stmt.args.join(' ')).split(':').map((x) => x.trim().toUpperCase());
      const excludes3des = tokens.some((x) => (x === '!3DES' || x === '!DES-CBC3' || x === '!DES' || x === '-3DES'));
      const hasHigh = tokens.indexOf('HIGH') >= 0;
      if (hasHigh && !excludes3des && !weak.length) {
        // 同一个问题往往在几十个 server 里重复出现，聚合成一条并注明数量，避免刷屏
        high3desHits.push(stmt);
      }
    }
    if (lower === 'ssl_dhparam' && /1024/.test(stmt.args.join(' '))) add('deprecated.ssl-dhparam-1024', stmt, {});
    if (lower === 'add_header' && chain.indexOf('if') >= 0) {
      add('semantics.add-header-in-if', stmt, { header: String(stmt.args[0] || '') });
    }
    if (lower === 'add_header' || lower === 'more_set_headers') {
      httpHas.add('any_add_header');
      const headerName = (stmt.args[0] || '').toLowerCase();
      // 直接写在 http 块里的 add_header 头名，供 server 内的 location 继承检测
      // 注意 chain 已被 unshift('main')，所以要排除 main/server/location/if
      const ctxNames = chain.filter((c) => c !== 'main');
      const isHttpLevel = ctxNames.length === 1 && ctxNames[0] === 'http';
      if (isHttpLevel && headerName && !httpLevelHeaders.includes(headerName)) {
        httpLevelHeaders.push(headerName);
      }
      if (headerName === 'strict-transport-security') {
        httpHas.add('hsts');
        if (isHttpLevel) httpLevelHstsFlag = true;
        if (!stmt.args.includes('always')) add('security.add-header-without-always', stmt, { header: 'Strict-Transport-Security' });
      }
    }
    if (lower === 'proxy_set_header' && (stmt.args[0] || '').toLowerCase() === 'host' && (stmt.args[1] || '') === '$http_host') {
      add('security.proxy-set-header-authorization', stmt, { varName: '$http_host' });
    }
    if (lower === 'root' && /\/root\b/.test(stmt.args.join(' '))) add('security.root-in-user-path', stmt, { path: stmt.args.join(' ') });
    if (lower === 'deny' && stmt.args[0] === 'all') {
      const parent = parentBlock(stmt);
      const tokens = parent && parent.children ? parent.children : [];
      const at = tokens.indexOf(stmt.tokens[0]);
      if (at >= 0 && tokens.slice(at + 1).some((t) => t.type === 'word' && String(t.value).toLowerCase() === 'allow')) {
        add('security.deny-all-except', stmt, {});
      }
    }
    if (lower === 'stub_status' || lower === 'status') {
      if (!locationHasAccessRestriction(parentBlock(stmt))) add('security.stub-status-open', stmt, {});
    }

    // ---- 性能 ----
    if (lower === 'gzip' && stmt.args[0] === 'on') httpHas.add('gzip');
    if (lower === 'brotli' && stmt.args[0] === 'on') httpHas.add('brotli');
    if (lower === 'sendfile' && stmt.args[0] === 'on') httpHas.add('sendfile');
    if (lower === 'expires') httpHas.add('expires');
    if (lower === 'open_file_cache') httpHas.add('open_file_cache');
    if (lower === 'worker_connections') {
      const n = parseInt(stmt.args[0], 10);
      if (Number.isFinite(n) && n < 1024) add('performance.worker-connections-low', stmt, { value: String(n) });
    }
    if (lower === 'client_max_body_size' && stmt.args[0] === '1m') add('performance.client-max-body-size-default', stmt, {});
    // nginx「If is Evil」：location 内的 if 才是官方明确不推荐的反模式；
    // server 层的 if（如 if ($host != $server_name) 重定向）属于常规做法，不报。
    // 注意：if 块的 ctx 末尾是它自己，父级要看倒数第二个。
    if (lower === 'if' && stmt.isBlock && chain[chain.length - 2] === 'location') {
      const cond = stmt.args.join(' ');
      add('semantics.if-is-evil', stmt, { condition: cond, context: 'location' });
    }

    // ---- 语义 ----
    // stream 段的 proxy_pass 是「TCP/UDP 转发」，参数是 host:port，不适用 HTTP 的 URI 规则
    const inStream = chain.indexOf('stream') >= 0;
    if (lower === 'proxy_pass' && !inStream) checkProxyPass(stmt, add);
    if (lower === 'alias') checkAlias(stmt, add);
    if (lower === 'rewrite') checkRewrite(stmt, add);

    // 只统计 http 语境下的 server 块；stream 里的 server 是 TCP 转发，不参与 HTTP 站点检查
    if (lower === 'server' && stmt.isBlock && chain.indexOf('stream') < 0) {
      serverCount++;
      const info = { stmt, block: stmt.block, listens: [], has443: false, has80: false, isDefault: false, hasHsts: false };
      for (const d of directivesOf(stmt.block)) {
        const dn = d.name.toLowerCase();
        if (dn !== 'listen') {
          // 检测本 server 内是否直接有 HSTS 头
          if (dn === 'add_header' && String(d.args[0] || '').toLowerCase() === 'strict-transport-security') info.hasHsts = true;
          continue;
        }
        const v = d.args.join(' ');
        info.listens.push({ line: d.tokens[0].line, column: d.tokens[0].column, value: v });
        if (/\b443\b/.test(v)) info.has443 = true;
        if (/\b80\b/.test(v)) info.has80 = true;
        if (/\bdefault_server\b/.test(v)) info.isDefault = true;
      }
      serverBlocks.push(info);
      checkAddHeaderInheritance(info, add, httpLevelHeaders);
      checkHiddenFiles(info, add);
    }
  }

  // stream 段里的指令不参与 HTTP 语义检查（proxy_pass/listen/server 含义完全不同）
  const inStreamCtx = (stmt) => contextOf(stmt).indexOf('stream') >= 0;
  const httpStatements = statements.filter((s) => !inStreamCtx(s));

  // 高频重复提示：聚合上报（只报一条，注明出现次数）
  if (high3desHits.length) {
    add('security.ssl-ciphers-high-3des', high3desHits[0], { count: String(high3desHits.length) });
  }
  const hasHttp = httpStatements.some((s) => s.name === 'http' && s.isBlock);
  const hasTls = httpStatements.some((s) => s.name === 'listen' && s.args.join(' ').includes('443')) || httpStatements.some((s) => s.name === 'ssl_certificate');
  if (hasHttp) {
    // HSTS 按 server 粒度检查：只有 http 级有 HSTS 才全体继承；否则每个 HTTPS server 都要有
    if (!httpLevelHstsFlag) {
      for (const info of serverBlocks) {
        if (info.has443 && !info.hasHsts) {
          const anchor = info.listens.find((l) => /\b443\b/.test(l.value)) || { line: info.stmt.line, column: 1 };
          add('security.missing-hsts', { line: anchor.line, column: anchor.column }, {});
        }
      }
    }
    if (!httpHas.has('gzip') && !httpHas.has('brotli')) add('performance.gzip-missing', firstTokenOf(statements, 'http'), {});
    if (!httpHas.has('sendfile')) add('performance.sendfile-missing', firstTokenOf(statements, 'http'), {});
    if (!httpHas.has('expires')) add('performance.missing-cache-expires', firstTokenOf(statements, 'http'), {});
    if (!httpHas.has('open_file_cache')) add('performance.open-file-cache-missing', firstTokenOf(statements, 'http'), {});
    if (httpStatements.some((s) => s.name === 'proxy_pass') && !httpStatements.some((s) => s.name === 'proxy_http_version')) {
      add('performance.proxy-http-version', firstTokenOf(statements, 'proxy_pass'), {});
    }
    if (hasTls && !httpHas.has('server_tokens_off')) add('security.server-tokens-default', firstTokenOf(statements, 'http'), {});
    // 全站没有生效的 access_log（被注释掉也算没有）：出问题时会完全失去访问审计能力
    const accessLogs = httpStatements.filter((x) => String(x.name).toLowerCase() === 'access_log');
    const hasRealAccessLog = accessLogs.some((x) => String((x.args || []).join(' ')).trim().toLowerCase() !== 'off');
    if (!hasRealAccessLog) {
      // 优先锚到被注释掉的 access_log 行，其次才退回 log_format 行
      const commentedLine = findCommentedAccessLog(srcText) || 0;
      add('performance.access-log-missing', commentedLine
        ? { line: commentedLine, column: 1 }
        : firstTokenOf(statements, 'log_format') || firstTokenOf(statements, 'http'), {
        // 有 log_format 却没启用 access_log，多半是被注释掉了
        hasFormat: httpStatements.some((x) => String(x.name).toLowerCase() === 'log_format') ? '1' : '0',
      });
    }
  }

  // 按 server 粒度统计：持有证书但本块内没写 ssl_protocols 的 server 会走 nginx 默认协议集，
  // 老版本默认含 TLSv1/1.1。只报一次，并说明受影响范围。
  if (hasTls) {
    const holders = new Map(); // serverKey -> { line, hasProtocols }
    for (const s of httpStatements) {
      const k = centerKey(s);
      if (!holders.has(k)) holders.set(k, { line: s.line, cert: false, protocols: false });
      const slot = holders.get(k);
      const n = String(s.name).toLowerCase();
      if (n === 'ssl_certificate') slot.cert = true;
      if (n === 'ssl_protocols') slot.protocols = true;
    }
    // http 级已声明 ssl_protocols 时，server 自动继承，无需再要求每个 server 都写
    const httpProtocols = httpStatements.some((x) => String(x.name).toLowerCase() === 'ssl_protocols' && (!x.ctx || x.ctx.length === 1));
    const missing = [];
    for (const [, slot] of holders) if (slot.cert && !slot.protocols && !httpProtocols) missing.push(slot);
    if (missing.length) {
      add('security.ssl-protocols-unset', { line: missing[0].line, column: 1 }, {
        servers: String(missing.length),
        total: String(holders.size),
      });
    }
  }  if (!serverCount && statements.length && !hasHttp) add('syntax.no-server-block', statements[0], {});

  // default_server：多个 server 监听同一端口时，缺少 default_server 会让未匹配域名落到第一个块
  if (serverBlocks.length > 1) {
    const with80 = serverBlocks.filter((s) => s.has80);
    const with443 = serverBlocks.filter((s) => s.has443);
    if (with80.length && !with80.some((s) => s.isDefault)) {
      add('semantics.default-server-missing', with80[0].listens[0], { port: '80' });
    }
    if (with443.length && !with443.some((s) => s.isDefault) && !with80.some((s) => s.isDefault)) {
      add('semantics.default-server-missing', with443[0].listens[0], { port: '443' });
    }
  }

  // 静态资源 location 缺少缓存配置
  for (const stmt of statements) {
    if (String(stmt.name) !== 'location' || !stmt.isBlock) continue;
    const pattern = stmt.args.join(' ');
    if (!looksLikeStaticLocation(pattern)) continue;
    if (blockHasDirective(stmt.block, ['expires', 'add_header', 'proxy_pass'])) continue;
    add('performance.static-cache-missing', stmt, { location: pattern });
  }

  checkVcsExposed(statements, add);

  checkDuplicateBlocks(statements, add);
  checkStreamAcl(statements, add);

  for (const stmt of statements) {
    if (String(stmt.name).toLowerCase() !== 'include') continue;
    const target = stmt.args.join(' ');
    if (target && (target.includes('*') || /\/(mime\.types|conf\.d|snippets)/.test(target))) {
      add('semantics.include-unresolved', stmt, { path: target });
    }
  }
}

/**
 * Gixy add_header_redefinition 的 interesting headers：只有这几个安全相关头
 * 的丢失才值得报，避免对任意自定义头名（如 Content-Type）刷屏。
 */
const INTERESTING_HEADERS = new Set([
  'x-frame-options',
  'x-content-type-options',
  'x-xss-protection',
  'content-security-policy',
  'cache-control',
]);

/**
 * add_header 继承陷阱：location 里只要出现一条 add_header，就会完全覆盖
 * http/server 级的全部 add_header（不是合并）。
 * Gixy 的 directives 含 if：server/location 下的 if 块里写 add_header，
 * 条件不命中时该分支的继承同样被打断，与 location 同级处理。
 */
function checkAddHeaderInheritance(info, add, httpHeaders) {
  const serverHeaders = directivesOf(info.block).filter((d) => d.name.toLowerCase() === 'add_header');
  // 合并 http 级头 + server 级头，作为「父级头」全集
  const serverNames = [];
  for (const n of httpHeaders || []) if (n && !serverNames.includes(n)) serverNames.push(n);
  for (const h of serverHeaders) {
    const n = String(h.args[0] || '').toLowerCase();
    if (n && !serverNames.includes(n)) serverNames.push(n);
  }
  // 只对 interesting headers 计算差集（Gixy：差集命中这 5 个头才报）
  const parentInteresting = serverNames.filter((n) => INTERESTING_HEADERS.has(n));
  if (!parentInteresting.length) return;

  // server 直接子级的 location / if，以及 location 子级里的 if（Gixy directives 含 if）
  const childBlocks = [];
  for (const child of info.block.children) {
    if (child.type !== 'block') continue;
    const name = String(child.name).toLowerCase();
    if (name === 'location' || name === 'if') childBlocks.push(child);
    if (name === 'location') {
      for (const grand of child.children || []) {
        if (grand.type === 'block' && String(grand.name).toLowerCase() === 'if') childBlocks.push(grand);
      }
    }
  }

  for (const child of childBlocks) {
    const localHeaders = directivesOf(child).filter((d) => d.name.toLowerCase() === 'add_header');
    if (!localHeaders.length) continue;
    const localNames = localHeaders.map((d) => String(d.args[0] || '').toLowerCase());
    const missing = parentInteresting.filter((n) => !localNames.includes(n));
    if (!missing.length) continue;
    const locPattern = (child.args || []).join(' ') || '/';
    add('security.add-header-inherit', localHeaders[0].tokens[0], {
      location: locPattern,
      missing: missing.slice(0, 4).join(', '),
      count: String(missing.length),
    });
  }
}

/** 隐藏文件暴露：根目录下没有针对 .env / .git 等点文件的 deny 规则时提示。 */
function checkHiddenFiles(info, add) {
  const rootDir = directivesOf(info.block).find((d) => d.name.toLowerCase() === "root");
  if (!rootDir) return;
  const rootPath = rootDir.args.join(" ");
  if (rootPath.split("/").filter(Boolean).length < 2) return;

  let hasDotRule = false;
  let flaggedVcs = false;
  for (const child of info.block.children) {
    if (child.type !== "block" || String(child.name).toLowerCase() !== "location") continue;
    const pattern = (child.args || []).join(" ");
    const isDotPattern = pattern.indexOf("\.") >= 0 || pattern.indexOf("\.") >= 0 || pattern.indexOf("(?!") >= 0;
    if (!isDotPattern) continue;
    const restricted = directivesOf(child).some((d) => ["deny", "return", "auth_basic", "internal"].includes(d.name.toLowerCase()));
    if (restricted) {
      hasDotRule = true;
      continue;
    }
    if ((pattern.indexOf(".git") >= 0 || pattern.indexOf(".svn") >= 0) && !flaggedVcs) {
      flaggedVcs = true;
      const anchor = child.children && child.children.length ? child.children[0] : child;
      add("security.svn-git-exposed", anchor, { path: pattern });
    } else if (!flaggedVcs) {
      hasDotRule = true;
    }
  }
  if (!hasDotRule) add("security.hidden-file-exposed", rootDir.tokens[0], { root: rootPath });
}

/** proxy_pass 四象限：location 结尾斜杠 × proxy_pass URI 结尾斜杠的路径拼接结果。 */
function checkProxyPass(stmt, add) {
  const target = stmt.args.join(' ');
  if (!target) return;
  const parent = parentBlock(stmt);
  const parentName = parent ? String(parent.name) : '';
  const parentIsRegex = parentName === 'location' && parent.args.length && /^(~|~\*)/.test(parent.args[0]);
  // exact location（location = /x）里 proxy_pass 带 URI 是「整 URI 替换」的正常用法，
  // 不参与前缀拼接的四象限判定（Gixy 同样不查 exact location 的 proxy_pass 拼接）。
  const parentIsExact = parentName === 'location' && parent.args.length && String(parent.args[0]).startsWith('=');

  // unix socket：参数是文件路径，没有 URI 拼接语义；且 new URL() 会把路径当 host
  // 解析失败 → 不做后续判定，避免把正常写法报成 invalid-value / prefix-mismatch。
  if (/^unix:/i.test(target)) return;

  if (target.includes('$')) return;

  try {
    new URL(target);
  } catch (_) {
    add('syntax.invalid-value', stmt, { directive: 'proxy_pass', value: target });
    return;
  }

  // 关键：proxy_pass http://host（无 URI）与 http://host/（URI 为单个 /）语义不同。
  //   无 URI → 透传，不改变请求 URI（最标准写法，不报）；
  //   URI=/   → 会做前缀替换，是「有 URI 且带斜杠」。
  const rawAfterHost = target.replace(/^[a-z]+:\/\/[^/]+/i, '');
  const noUri = rawAfterHost === '';
  const uriHasSlash = !noUri && rawAfterHost.endsWith('/');
  const locPath = parentIsRegex ? '' : parent && parent.args.length ? parent.args.join(' ') : '';
  const locHasSlash = locPath.endsWith('/');

  if (parentIsRegex && !noUri) {
    add('semantics.proxy-pass-uri-ignored', stmt, { target });
    return;
  }
  if (noUri) return;

  if (locPath && locHasSlash && !uriHasSlash) {
    add('semantics.proxy-pass-trailing-slash', stmt, { location: locPath, target, mode: 'strip-keep' });
  } else if (locPath && !locHasSlash && uriHasSlash) {
    add('semantics.proxy-pass-trailing-slash', stmt, { location: locPath, target, mode: 'keep-strip' });
  } else if (locPath && !locHasSlash && !uriHasSlash && !parentIsExact) {
    const locPrefix = locPath.replace(/^\^~/, '').replace(/^=/, '');
    if (locPrefix.startsWith('/') && rawAfterHost.startsWith('/') && !rawAfterHost.startsWith(locPrefix)) {
      add('semantics.proxy-pass-trailing-slash', stmt, { location: locPath, target, mode: 'prefix-mismatch' });
    }
  }
}

/**
 * alias 规则（对齐 Gixy alias_traversal）：
 *   1. 从 alias 语句向上找最近的 location 祖先（Gixy: directive.parents 里最近的 location）；
 *   2. exact（=）与 regex（~ / ~*）location 直接豁免——exact 是单文件映射无拼接风险，
 *      regex 的匹配结果不是固定前缀，不适用「前缀拼接」模型；
 *   3. 前缀 location（含 ^~、无修饰符）且 path 不以 / 结尾 → 目录穿越：
 *      alias 带斜杠 → HIGH（error），不带斜杠 → MEDIUM（warn）；
 *   4. location 带斜杠、alias 不带 → 语义级斜杠不匹配。
 */
function checkAlias(stmt, add) {
  const v = stmt.args.join(' ');
  if (!v || v.includes('$')) return;

  // 向上找最近的 location 祖先（ctx 链自外向内，最后一个 location 即直接/最近祖先）
  let loc = null;
  for (let i = stmt.ctx.length - 1; i >= 0; i--) {
    const node = stmt.ctx[i];
    if (node && String(node.name).toLowerCase() === 'location') { loc = node; break; }
  }
  if (!loc) return;
  const locArgs = loc.args || [];
  const locPath = locArgs.join(' ');
  // location 无参数属畸形配置，nginx -t 会直接拒绝；不报穿越，避免 location 为空的噪音告警
  if (!locPath) return;

  const modifier = locArgs.length ? String(locArgs[0]) : '';
  if (modifier.startsWith('=')) return; // exact location：整 URI 映射到单个文件，无穿越风险
  if (/^(~|~\*)/.test(modifier)) {
    add('semantics.alias-regex-location', stmt, { alias: v, location: locPath });
    return;
  }

  // ^~ 或无修饰符 → 前缀 location：只有 path 不以 / 结尾才有拼接穿越风险
  if (!locPath.endsWith('/')) {
    add('security.alias-traversal', stmt, {
      alias: v,
      location: locPath,
      mode: v.endsWith('/') ? 'alias-slash' : 'no-slash',
    }, v.endsWith('/') ? 'error' : 'warn');
    return;
  }
  if (!v.endsWith('/')) {
    add('semantics.alias-trailing-slash', stmt, { alias: v, location: locPath });
  }
}

/** rewrite 标志位：location 内缺 flag、用 last 造成循环。 */
function checkRewrite(stmt, add) {
  const parent = parentBlock(stmt);
  if (!parent || String(parent.name) !== 'location') return;
  const flag = stmt.args[stmt.args.length - 1];
  const known = ['last', 'break', 'redirect', 'permanent'];
  if (!known.includes(flag)) {
    add('semantics.rewrite-in-location-missing-flag', stmt, { rule: stmt.args[0] || '' });
    return;
  }
  if (flag !== 'last') return;
  const replacement = stmt.args[1] || '';
  const locPath = (parent.args || []).join(' ');
  const bare = locPath.replace(/^\^~/, '').replace(/=$/, '');
  if (bare && bare !== '/' && replacement.startsWith(bare)) {
    add('semantics.rewrite-loop-risk', stmt, { rule: stmt.args[0] || '', target: replacement, location: locPath });
  } else {
    add('semantics.rewrite-last-in-location', stmt, { rule: stmt.args[0] || '' });
  }
}

/** 完全重复的配置块（同层同名的指令序列一致）。 */
/** .git/.svn 目录显式暴露（与 root 无关，只要 location 指向它且没封禁就报）。 */
function checkVcsExposed(statements, add) {
  for (const stmt of statements) {
    if (String(stmt.name) !== 'location' || !stmt.isBlock) continue;
    const pattern = stmt.args.join(' ');
    if (!(pattern.indexOf('.git') >= 0 || pattern.indexOf('.svn') >= 0)) continue;
    const restricted = directivesOf(stmt.block).some((d) => {
      const n = d.name.toLowerCase();
      return n === 'deny' || n === 'return' || n === 'auth_basic' || n === 'internal';
    });
    if (restricted) continue;
    const anchorToken = stmt.block.children && stmt.block.children.length ? stmt.block.children[0] : stmt;
    add('security.svn-git-exposed', anchorToken, { path: pattern });
  }
}
/** 取一个块内的直接指令文本（名称 + 参数），用于比较。 */
function blockDirectiveText(block) {
  const out = [];
  let bucket = [];
  for (const c of block.children || []) {
    if (c.type === 'word' || c.type === 'string') bucket.push(c);
    else if (c.type === 'semicolon') {
      if (bucket.length) out.push(bucket.map((t) => t.value).join(' '));
      bucket = [];
    } else if (c.type === 'block') bucket = [];
  }
  return out;
}

/**
 * 提取块结构的「形状」：只保留指令名与子块层级，丢弃具体参数值。
 * 用于识别「同一套模板复制出来、只改了端口/域名/后端」的 server 块。
 */
function blockShape(block, depth) {
  const out = [];
  let bucket = [];
  for (const c of block.children || []) {
    if (c.type === 'word' || c.type === 'string') {
      bucket.push(c);
      continue;
    }
    if (c.type === 'semicolon') {
      if (bucket.length) out.push(String(bucket[0].value).toLowerCase());
      bucket = [];
      continue;
    }
    if (c.type === 'block') {
      bucket = [];
      const name = String(c.name).toLowerCase();
      out.push('{' + name + (depth < 2 ? blockShape(c, depth + 1) : '') + '}');
    }
  }
  return out.sort().join(',');
}

/** 取语句所在 server 的 listen + server_name（作为「上下文指纹」）。 */
function serverFingerprint(stmt) {
  const chain = stmt.ctx || [];
  for (let i = chain.length - 1; i >= 0; i--) {
    const node = chain[i];
    if (String(node.name).toLowerCase() !== 'server') continue;
    const dirs = blockDirectiveText(node).map((d) => d.toLowerCase());
    const listen = dirs.filter((d) => d.startsWith('listen')).join('&');
    const name = dirs.filter((d) => d.startsWith('server_name')).join('&');
    return listen + '##' + name;
  }
  return '';
}

/**
 * 重复配置块检测，分两级：
 *   1) 完全重复：块内容一致「且」所在 server 的 listen/server_name 也一致 —— 抽 include 能等价替换；
 *   2) 结构相似：块内容一致但 listen/server_name 不同 —— 只能抽成「模板」，
 *      因为端口和域名依然是每个块必须自带的信息，不能一键合并。
 */

/**
 * stream 段的转发端口是否配了访问控制。
 * Redis / Mongo / MySQL 这类内网服务经 stream 转发时如果没有 allow/deny，
 * 一旦端口在路由器上映射出去，就等于把无认证服务直接暴露到公网。
 */
function checkStreamAcl(statements, add) {
  const risky = [];
  for (const stmt of statements) {
    if (String(stmt.name).toLowerCase() !== 'server' || !stmt.isBlock) continue;
    if ((stmt.ctx || []).every((c) => String(c.name).toLowerCase() !== 'stream')) continue;
    const dirs = directivesOf(stmt.block).map((d) => d.name.toLowerCase());
    if (dirs.indexOf('proxy_pass') < 0) continue;
    risky.push({ stmt, acl: dirs.indexOf('allow') >= 0 || dirs.indexOf('deny') >= 0 });
  }
  if (!risky.length) return;
  // stream 级 allow/deny 对内部所有 server 生效
  const streamBlocks = statements.filter((s) => String(s.name).toLowerCase() === 'stream' && s.isBlock);
  const streamLevelAcl = streamBlocks.some((s) => {
    const dirs = directivesOf(s.block).map((d) => d.name.toLowerCase());
    return dirs.indexOf('allow') >= 0 || dirs.indexOf('deny') >= 0;
  });
  if (streamLevelAcl) return;
  const exposed = risky.filter((r) => !r.acl);
  if (!exposed.length) return;
  add('security.stream-no-acl', exposed[0].stmt, {
    count: String(exposed.length),
    total: String(risky.length),
  });
}
function checkDuplicateBlocks(statements, add) {
  const seen = new Map();
  const templateGroups = new Map();
  for (const stmt of statements) {
    if (!stmt.isBlock) continue;
    const name = String(stmt.name).toLowerCase();
    if (!['location', 'server', 'upstream'].includes(name)) continue;
    // server_name 不进签名（同一 server 多域名很常见），listen 必须进签名
    const body = blockDirectiveText(stmt.block)
      .map((d) => d.toLowerCase())
      .filter((d) => !d.startsWith('server_name'))
      .sort()
      .join('|');
    if (!body) continue;
    const ctxFp = serverFingerprint(stmt);
    const fullSig = name + '::' + body + '::' + ctxFp;
    // 模板相似性只看结构形状（忽略端口/域名/后端等具体值）
    const shapeSig = name + '::' + (name === 'server' ? blockShape(stmt.block, 0) : body);

    if (seen.has(fullSig)) {
      const prev = seen.get(fullSig);
      add('conflict.duplicate-block', stmt, { block: name, firstLine: String(prev.line), location: (stmt.args || []).join(' ') });
    } else {
      seen.set(fullSig, stmt);
    }

    if (!templateGroups.has(shapeSig)) templateGroups.set(shapeSig, []);
    templateGroups.get(shapeSig).push(stmt);
  }

  // 结构相似的 server 块：同一形状出现 3 次以上且确实有差异，才提示模板化
  for (const [, group] of templateGroups) {
    if (group.length < 3) continue;
    if (String(group[0].name).toLowerCase() !== 'server') continue;
    const ctxs = group.map((s) => serverFingerprint(s));
    const unique = new Set(ctxs);
    if (unique.size === 1) continue; // 全都相同 → 已被上面判为完全重复
    const sample = group[0];
    const locs = blockDirectiveText(sample.block).filter((d) => d.startsWith('location')).length;
    const locTotal = (sample.block.children || []).filter((c) => c.type === 'block' && String(c.name).toLowerCase() === 'location').length;
    add('conflict.template-servers', sample, {
      count: String(group.length),
      variants: String(unique.size),
      lines: group.slice(0, 5).map((s) => s.line).join(', '),
      locations: String(locTotal || locs),
    });
  }
}
/* ============================== Apache 检查 ============================== */

const APACHE_SECTIONS = {
  virtualhost: 'main',
  directory: 'main|virtualhost',
  directorymatch: 'main|virtualhost',
  files: 'virtualhost|directory',
  filesmatch: 'virtualhost|directory',
  location: 'virtualhost',
  locationmatch: 'virtualhost',
  ifmodule: 'main|virtualhost|directory|files|location',
  ifdefine: 'main|virtualhost|directory|files|location',
  ifversion: 'main|virtualhost|directory|files|location',
  elseif: 'ifmodule|ifdefine|ifversion',
  else: 'ifmodule|ifdefine|ifversion',
  requireall: 'directory|location',
  proxy: 'virtualhost',
  limit: 'directory|location',
  limitexcept: 'directory',
};

function checkApache(statements, add) {
  const hasHsts = statements.some(
    (s) => String(s.name).toLowerCase() === 'header' && s.args.join(' ').toLowerCase().includes('strict-transport-security'),
  );
  const has443 = statements.some((s) => String(s.name).toLowerCase() === 'listen' && s.args.join(' ').includes('443'))
    || statements.some((s) => String(s.name).toLowerCase() === 'virtualhost' && s.args.join(' ').includes('443'));
  const hasCompression = statements.some((s) => ['deflatecompression', 'brotlicompression', 'addoutputfilterbytype'].includes(String(s.name).toLowerCase()))
    || statements.some((s) => String(s.name).toLowerCase() === 'addtype' && s.args.join(' ').toLowerCase().includes('deflate'));
  const hasExpires = statements.some((s) => String(s.name).toLowerCase() === 'expiresactive')
    || statements.some((s) => String(s.name).toLowerCase() === 'header' && s.args.join(' ').toLowerCase().includes('cache-control'));
  const keepAliveOff = statements.some((s) => String(s.name).toLowerCase() === 'keepalive' && String(s.args[0]).toLowerCase() === 'off');

  for (const stmt of statements) {
    const name = String(stmt.name || '');
    const lower = name.toLowerCase();
    const args = stmt.args.join(' ');
    const lowerArgs = args.toLowerCase();

    if (stmt.isBlock) {
      const need = APACHE_SECTIONS[lower];
      const parent = stmt.ctx.length > 1 ? String(stmt.ctx[stmt.ctx.length - 2].name).toLowerCase() : 'main';
      if (need && !need.split('|').includes(parent)) add('syntax.wrong-context', stmt, { directive: '<' + name + '>', context: parent });
      if ((lower === 'virtualhost' || lower === 'directory' || lower === 'location') && !stmt.args.length) {
        add('syntax.missing-arg', stmt, { directive: name });
      }
    }

    if (lower === 'sslciphercheck') add('deprecated.apache-ssl-off', stmt, { directive: name });
    if (lower === 'sslcertificatechainfile') add('deprecated.apache-ssl-have-certs', stmt, { directive: name });
    if (lower === 'sslprotocol' && /sslv2|sslv3|\ball\b/i.test(args)) add('deprecated.apache-ssl-protocol-all', stmt, { directive: name, value: args });
    if (lower === 'sslciphersuite' || lower === 'sslcipher') add('deprecated.apache-ssl-cipher', stmt, { directive: name });
    if (lower === 'allow' || lower === 'deny' || lower === 'order') {
      add('deprecated.apache-allow-from', stmt, { directive: name + ' ' + args.replace(/^from\s+/i, '') });
    }

    if (lower === 'options' && /(^|\s)\+?indexes(\s|$)/i.test(args) && !/(^|\s)-indexes(\s|$)/i.test(args)) {
      add('security.apache-options-indexes', stmt, { value: args });
    }
    if (lower === 'options' && /followsymlinks/i.test(args)) add('security.apache-follow-symlinks', stmt, { value: args });
    if (lower === 'servertokens' && /^(full|minor)$/i.test(args.trim())) add('security.apache-server-signature', stmt, { value: args });
    if (lower === 'serversignature' && /^on$/i.test(args.trim())) add('security.apache-server-signature', stmt, { value: args });
    if (lower === 'allowoverride' && /^(all|options|fileinfo)/i.test(args.trim())) add('security.apache-no-override', stmt, { value: args });
    if (lower === 'require' && /all\s+granted/i.test(args)) {
      const parent = parentBlock(stmt);
      const o = parent && parent.args && parent.args.length ? String(parent.args[0]) : '';
      if (o === '/' || /(^|\/)(root|etc|private)(\/|$)/.test(o)) add('security.apache-require-all-granted', stmt, { value: args, path: o });
    }
    if (lower === 'header' && lowerArgs.includes('strict-transport-security') && !lowerArgs.includes('always')) {
      add('security.add-header-without-always', stmt, { header: 'Strict-Transport-Security' });
    }

    if (lower === 'rewriterule') {
      const flags = (stmt.args[stmt.args.length - 1] || '').toLowerCase();
      if (flags.startsWith('[') && !/\bl\b/.test(flags.replace(/\]$/, ''))) add('semantics.apache-rewrite-no-l', stmt, { rule: args });
      if (/r=30[12]/i.test(flags) && !/\bl\b/.test(flags)) add('semantics.apache-redirect-without-l', stmt, { rule: args });
    }
  }

  const anchor = statements.length ? statements[0] : { line: 1, column: 1 };
  if (has443 && !hasHsts) add('security.apache-missing-hsts', anchor, {});
  if (!hasCompression) add('performance.apache-no-compression', anchor, {});
  if (!hasExpires) add('performance.apache-no-expires', anchor, {});
  if (keepAliveOff) add('performance.apache-keepalive-off', anchor, {});
}

/* ============================== 多文件 / include ============================== */

/**
 * 把多个文件按 include 关系拼接成一份可校验的文本。
 * 只做能确定的事：能命中的 include 就地展开并标注来源，命中不了的保留原样。
 */
export function mergeFiles(files) {
  const list = Array.isArray(files) ? files.filter((f) => f && typeof f.content === "string") : [];
  if (!list.length) return { text: "", expanded: 0, missing: [], appended: [], files: 0 };

  const byPath = new Map();
  for (const f of list) byPath.set(normalizePath(f.path), f);

  const missing = [];
  let expanded = 0;
  const stack = [];
  const appended = [];

  const readFile = (file) => {
    const key = normalizePath(file.path);
    if (stack.includes(key)) return "# [include 循环，已跳过] " + file.path;
    stack.push(key);
    const out = [];
    for (const line of String(file.content).split("\n")) {
      const trimmed = line.trim();
      let target = "";
      if (trimmed.indexOf("include") === 0) {
        const semi = trimmed.indexOf(";");
        if (semi > 0) target = trimmed.slice(7, semi).trim();
      }
      if (!target) { out.push(line); continue; }
      const hit = resolveInclude(target, byPath);
      if (!hit) { missing.push(target); out.push(line); continue; }
      expanded += 1;
      out.push("# ==== " + target + " 展开自 " + file.path + " ====");
      out.push(readFile(hit));
      out.push("# ==== " + target + " 结束 ====");
    }
    stack.pop();
    return out.join("\n");
  };

  const text = readFile(list[0]);

  // 没被任何 include 命中的文件：作为额外配置追加在末尾，保证同样被检查
  const used = new Set([normalizePath(list[0].path)]);
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (t.indexOf("# ==== ") !== 0) continue;
    const m = t.match(/^# ==== (\S+) /);
    if (!m) continue;
    const hit = resolveInclude(m[1], byPath);
    if (hit) used.add(normalizePath(hit.path));
  }
  let outText = text;
  for (const f of list) {
    const key = normalizePath(f.path);
    if (used.has(key)) continue;
    appended.push(f.path);
    outText += "\n# ==== " + f.path + " (未被 include 引用，追加检查) ====\n" + f.content;
  }

  return { text: outText, expanded, missing, appended, files: list.length };
}
function normalizePath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
}

function resolveInclude(target, byPath) {
  const clean = normalizePath(target);
  if (byPath.has(clean)) return byPath.get(clean);
  const baseName = clean.split('/').pop();
  for (const [p, f] of byPath) {
    if (p === clean || p.endsWith('/' + clean) || p.split('/').pop() === baseName) return f;
    if (clean.endsWith('/' + p)) return f;
  }
  if (clean.includes('*')) {
    const idx = clean.indexOf('*');
    const prefix = clean.slice(0, idx);
    const suffix = clean.slice(idx + 1);
    for (const [p, f] of byPath) {
      if (p.startsWith(prefix.slice(prefix.lastIndexOf('/') + 1)) && p.endsWith(suffix)) return f;
      if (p.includes(prefix) && p.endsWith(suffix)) return f;
    }
  }
  return null;
}

/* ============================== 结果整形 ============================== */

export function groupByCategory(issues) {
  const groups = {};
  for (const it of issues) (groups[it.category] = groups[it.category] || []).push(it);
  return groups;
}

export function sortIssues(issues) {
  return issues.slice().sort((a, b) => {
    const s = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    return s !== 0 ? s : a.line - b.line;
  });
}

/** 可开关的规则清单（供设置面板渲染）。 */
export function listRules() {
  return Object.keys(RULE_META).map((code) => ({
    code,
    severity: RULE_META[code].severity,
    category: RULE_META[code].category,
  }));
}
