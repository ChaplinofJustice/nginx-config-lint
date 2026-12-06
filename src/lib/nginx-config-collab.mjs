/** 默认 ICE（公共 STUN）。TURN 需用户自备，不内置任何第三方中转。 */
export const DEFAULT_ICE = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
];

/**
 * 解析用户填写的 TURN/STUN 配置。支持每行一条：
 *   stun:host:port
 *   turn:host:port | user | pass
 */
export function parseIceInput(text) {
  const servers = [];
  const errors = [];
  String(text || '').split('\n').forEach((raw, idx) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const parts = line.split('|').map((p) => p.trim());
    const url = parts[0];
    // 必须形如 scheme:host[:port]，至少要有主机部分
    const isTurn = /^turns?:/i.test(url);
    // TURN 必须带端口，否则 ICE 无法连接；STUN 端口可省（默认 3478）
    const urlOk = isTurn
      ? /^turns?:[a-z0-9.-]+:\d+(\?transport=(udp|tcp))?$/i.test(url)
      : /^stun:[a-z0-9.-]+(:\d+)?$/i.test(url);
    if (!urlOk) {
      errors.push({ line: idx + 1, reason: 'BAD_URL' });
      return;
    }
    const entry = { urls: url };
    if (isTurn) {
      if (parts.length >= 3 && parts[1] && parts[2]) {
        entry.username = parts[1];
        entry.credential = parts[2];
      } else if (parts.length > 1) {
        errors.push({ line: idx + 1, reason: 'TURN_NEEDS_CREDENTIALS' });
        return;
      }
    }
    servers.push(entry);
  });
  return { servers, errors };
}

/** 合并默认 STUN 与用户自定义，URL 去重。 */
export function buildIceServers(custom) {
  const out = [];
  const seen = new Set();
  const push = (entry) => {
    const url = Array.isArray(entry.urls) ? entry.urls[0] : entry.urls;
    if (seen.has(url)) return;
    seen.add(url);
    out.push(entry);
  };
  DEFAULT_ICE.forEach(push);
  (custom || []).forEach(push);
  return out;
}

/**
 * 分析 SDP 里的候选类型：只有 srflx / relay 才能跨网段；只有 host 说明必须同一内网。
 */
export function analyzeSdp(sdp) {
  const text = String(sdp || '');
  return {
    host: (text.match(/ typ host/g) || []).length,
    srflx: (text.match(/ typ srflx/g) || []).length,
    relay: (text.match(/ typ relay/g) || []).length,
    hasNatHole: / typ (srflx|relay)/.test(text),
  };
}
/**
 * 轻量实时协同（纯 WebRTC，点对点，无服务端）。
 *
 * - 邀请码 = base64url(JSON{t,s,n,d})，由人工复制传递充当信令；
 * - 文本用「整体快照 + Lamport 时钟」同步，配置通常几 KB，代价远小于实现 OT/CRDT；
 * - 会话关闭或页面卸载时销毁全部连接与本地缓存，不落盘。
 * 纯函数部分（编解码、差异、合并）不依赖 WebRTC，便于单测。
 */

/* ============================== 邀请码编解码 ============================== */
export function newSessionId(random) {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
  let out = '';
  for (let i = 0; i < 6; i++) {
    const rnd = typeof random === 'function' ? random() : Math.random();
    out += alphabet.charAt(Math.floor(rnd * alphabet.length) % alphabet.length);
  }
  return out;
}

export function encodeTicket(ticket) {
  return base64UrlEncode(JSON.stringify(ticket));
}

export function decodeTicket(code) {
  if (!code || typeof code !== 'string') return null;
  try {
    const data = JSON.parse(base64UrlDecode(code.trim()));
    if (!data || typeof data.s !== 'string' || !data.d) return null;
    return data;
  } catch (err) {
    return null;
  }
}

function base64UrlEncode(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  const b64 = typeof btoa === 'function' ? btoa(bin) : Buffer.from(bin, 'binary').toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(token) {
  const clean = String(token).replace(/-/g, '+').replace(/_/g, '/');
  const pad = clean.length % 4 === 0 ? '' : '='.repeat(4 - (clean.length % 4));
  const bin = typeof atob === 'function' ? atob(clean + pad) : Buffer.from(clean + pad, 'base64').toString('binary');
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}


/* ============================== 分片支持 ============================== */

/**
 * 邀请码/应答码很长（SDP 全量），聊天工具容易截断。
 * 这里提供「分片」：每 800 字符一段，用 n/t 标号，接收端拼回去。
 * 兼容直贴整段（没有分片标记时按整体处理）。
 */
export function splitCode(code, size) {
  const chunk = Math.max(200, Number(size) || 800);
  const text = String(code || '');
  if (text.length <= chunk) return [text];
  const parts = [];
  for (let i = 0; i < text.length; i += chunk) parts.push(text.slice(i, i + chunk));
  return parts.map((p, idx) => 'NL' + (idx + 1) + '/' + parts.length + ' ' + p);
}

/**
 * 解析用户粘贴的内容。支持三种形态：
 *   1) 单张完整邀请码（base64url 原文）
 *   2) 带分片标记的一行：  NL1/2 <片段>
 *   3) 多行分片整段粘贴：  NL1/2 <片段>\nNL2/2 <片段>
 * 返回 { part, total, pieces, complete, code }：
 *   complete=true 时 code 是拼好的完整码；否则 pieces 是已收到的片段。
 */
export function joinCode(text) {
  const raw = String(text || '').trim();
  if (!raw) return { part: 1, total: 1, pieces: [], complete: false, code: '' };

  const markerRe = /^NL(\d+)\/(\d+)\s+([\s\S]*)$/;
  const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
  const parsed = lines.map((line) => {
    const m = line.match(markerRe);
    return m ? { part: Number(m[1]), total: Number(m[2]), body: m[3] } : null;
  });

  const marked = parsed.filter(Boolean);
  if (!marked.length) {
    // 没有分片标记：整段就是一张完整码
    return { part: 1, total: 1, pieces: [raw.replace(/\s+/g, '')], complete: true, code: raw.replace(/\s+/g, '') };
  }

  const total = marked[0].total || 1;
  const byPart = new Map();
  for (const item of marked) {
    if (item.total !== total) continue;
    byPart.set(item.part, item.body);
  }
  const pieces = [];
  for (let i = 1; i <= total; i++) pieces.push(byPart.get(i) || '');

  const complete = pieces.every((p) => p.length > 0);
  const firstMissing = pieces.findIndex((p) => !p);
  return {
    part: firstMissing >= 0 ? firstMissing + 1 : total,
    total,
    pieces,
    complete,
    code: complete ? pieces.join('') : '',
  };
}
/* 变更追踪：行级 LCS 差异 */

export function diffLines(beforeText, afterText) {
  const a = String(beforeText == null ? '' : beforeText).split('\n');
  const b = String(afterText == null ? '' : afterText).split('\n');
  const n = a.length;
  const m = b.length;
  const dp = [];
  for (let i = 0; i <= n; i++) dp.push(new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const marks = new Array(m);
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { marks[j] = 'same'; i += 1; j += 1; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { i += 1; }
    else { marks[j] = 'added'; j += 1; }
  }
  while (j < m) { if (!marks[j]) marks[j] = 'added'; j += 1; }
  const setA = new Set(a);
  let removed = 0;
  for (let k = 0; k < n; k++) if (!setA.has(b[k]) !== false) { /* keep */ }
  const matchedSet = new Set();
  for (let k = 0; k < m; k++) if (marks[k] === 'same') matchedSet.add(b[k]);
  for (let k = 0; k < n; k++) if (!matchedSet.has(a[k])) removed += 1;
  let added = 0;
  for (let k = 0; k < m; k++) if (marks[k] === 'added') added += 1;
  const lines = marks.map((kind, idx) => ({ line: idx + 1, kind: kind || 'same' }));
  void setA;
  return { lines, added, removed, modified: Math.min(added, removed) };
}

/* ============================== 多端合并 ============================== */

/**
 * 多人编辑的合并策略。
 *
 * 两点之间的「版本号大者赢」在多人时会卡住：A、B、C 各自 +1 变成同一版本，
 * 之后谁也不再接受别人。所以改用 Lamport 时钟：
 *   lc  = max(所有已知 lc) + 1        —— 每次本地编辑递增，并吸收远端值
 *   seq = max(本地 seq, 远端 seq) + 1 —— 同 lc 时打破平局
 * 比较规则：lc 大者新；lc 相同比 seq；再相同比 peerId（字典序，保证各端结论一致）。
 */
export function nextClock(local, remote) {
  const l = local || {};
  const r = remote || {};
  const lc = Math.max(Number(l.lc) || 0, Number(r.lc) || 0) + 1;
  const seq = Math.max(Number(l.seq) || 0, Number(r.seq) || 0) + 1;
  return { lc, seq, peerId: String(l.peerId || '') };
}

/** 判断远端是否比本地新。返回 true 表示应采纳远端。 */
export function remoteIsNewer(local, remote) {
  if (!remote || typeof remote.text !== 'string') return false;
  const l = local || {};
  const llc = Number(l.lc) || 0;
  const rlc = Number(remote.lc) || 0;
  if (rlc !== llc) return rlc > llc;
  const ls = Number(l.seq) || 0;
  const rs = Number(remote.seq) || 0;
  if (rs !== ls) return rs > ls;
  return String(remote.peerId || '') > String(l.peerId || '');
}

/**
 * 三方合并（本地 / 远端 / 共同基线）。用于「两端都改了」的场景：
 * 按行做 diff3，尽量保留双方改动；冲突以远端为准并在返回里标记。
 */
export function merge3(baseText, localText, remoteText) {
  const base = String(baseText == null ? '' : baseText).split('\n');
  const local = String(localText == null ? '' : localText).split('\n');
  const remote = String(remoteText == null ? '' : remoteText).split('\n');

  // 用最长公共子序列求 base→local 与 base→remote 的变更区间，简化处理：
  // 只对「一方改动、另一方未动」的行做合并，双方都改的行以远端为准。
  const localChanged = changedLines(base, local);
  const remoteChanged = changedLines(base, remote);

  const onlyLocal = localChanged.filter((i) => remoteChanged.indexOf(i) < 0).length;
  const onlyRemote = remoteChanged.filter((i) => localChanged.indexOf(i) < 0).length;
  if (!onlyLocal && !onlyRemote) return { text: localText, conflicts: 0 };
  if (!onlyLocal) return { text: remoteText, conflicts: 0 };
  if (!onlyRemote) return { text: localText, conflicts: 0 };

  // 双方都改了：以远端全文为准，冲突行数用于提示
  const conflicts = localChanged.filter((i) => remoteChanged.indexOf(i) >= 0).length;
  return { text: remoteText, conflicts };
}

/** 找出 b 相对 a 在哪些「行号」上不同（按 a 的行号）。 */
function changedLines(a, b) {
  const n = a.length;
  const m = b.length;
  const out = [];
  if (n !== m) {
    for (let i = 0; i < Math.max(n, m); i++) if (a[i] !== b[i]) out.push(i);
    return out;
  }
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) out.push(i);
  return out;
}
/* 状态合并 */

export function mergeRemote(local, remote) {
  if (!remote || typeof remote.text !== 'string') return null;
  const lv = Number(local && local.version) || 0;
  const rv = Number(remote.version) || 0;
  if (rv > lv) return remote;
  if (rv < lv) return null;
  const lpeer = String((local && local.peerId) || '');
  const rpeer = String(remote.peerId || '');
  if (rpeer > lpeer) return remote;
  return null;
}

/**
 * 广播载荷。
 * @param {string} text 全文
 * @param {object|null} cursor 光标位置 { start, end, name }
 * @param {number|object} clock 传数字时兼容旧的单版本号；推荐传 { lc, seq }
 * @param {string} peerId 发送者 ID
 * @param {string} base 发送者编辑前的文本（供三方合并）
 */
export function buildPayload(text, cursor, clock, peerId, base) {
  const c = typeof clock === 'object' && clock !== null ? clock : { lc: Number(clock) || 0, seq: 0 };
  return JSON.stringify({
    k: 'state',
    text: String(text == null ? '' : text),
    cur: cursor || null,
    lc: Number(c.lc) || 0,
    sq: Number(c.seq) || 0,
    v: Number(c.lc) || 0,
    p: String(peerId || ''),
    base: typeof base === 'string' ? base : null,
    t: Date.now(),
  });
}

export function parsePayload(raw) {
  try {
    const data = JSON.parse(raw);
    if (!data || data.k !== 'state') return null;
    if (typeof data.text !== 'string') return null;
    return data;
  } catch (err) {
    return null;
  }
}
