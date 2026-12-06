/**
 * Nginx / Apache 配置渲染辅助（纯函数，无 DOM）。
 * 1) 把配置切成可高亮的片段；2) 计算可折叠块；3) 生成/解析分享快照；4) 猜语言。
 */

/** 把一行配置切成片段：[{ text, type }]，type ∈ plain|directive|arg|comment|punct|variable|string。 */
export function highlightLine(line) {
  const src = String(line ?? '');
  if (!src) return [{ text: '', type: 'plain' }];
  const out = [];
  const push = (text, type) => {
    if (!text) return;
    const last = out[out.length - 1];
    if (last && last.type === type) last.text += text;
    else out.push({ text, type });
  };

  let i = 0;
  while (i < src.length && (src[i] === ' ' || src[i] === '\t')) {
    push(src[i], 'plain');
    i++;
  }

  let isFirstWord = true;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '#') {
      push(src.slice(i), 'comment');
      break;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < src.length && src[j] !== quote) {
        if (src[j] === '\\') j++;
        j++;
      }
      push(src.slice(i, Math.min(j + 1, src.length)), 'string');
      i = j + 1;
      continue;
    }
    if (ch === ';' || ch === '{' || ch === '}' || ch === '<' || ch === '>') {
      push(ch, 'punct');
      i++;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      push(ch, 'plain');
      i++;
      continue;
    }
    let j = i;
    while (j < src.length && !/[\s;{}<>]/.test(src[j]) && src[j] !== '#') j++;
    const word = src.slice(i, j);
    if (word.startsWith('$')) push(word, 'variable');
    else if (isFirstWord) {
      push(word, 'directive');
      isFirstWord = false;
    } else push(word, 'arg');
    i = j;
  }
  return out.length ? out : [{ text: '', type: 'plain' }];
}

/** 计算可折叠块：[{ startLine, endLine, label }]，行号 1 起。 */
export function foldableBlocks(text) {
  const lines = String(text ?? '').split('\n');
  const stack = [];
  const blocks = [];
  for (let n = 0; n < lines.length; n++) {
    const raw = lines[n];
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (ch === '#') break;
      if (ch === '"' || ch === "'") {
        const quote = ch;
        i++;
        while (i < raw.length && raw[i] !== quote) {
          if (raw[i] === '\\') i++;
          i++;
        }
        continue;
      }
      if (ch === '{') {
        stack.push({ line: n + 1, head: raw.slice(0, i).trim() });
      } else if (ch === '}') {
        const opened = stack.pop();
        if (opened) {
          const label = opened.head.split(/\s+/).slice(0, 2).join(' ') || '{}';
          if (n + 1 > opened.line) blocks.push({ startLine: opened.line, endLine: n + 1, label });
        }
      }
    }
  }
  return blocks;
}

/** 分享快照：base64url(JSON)。 */
export function encodeSnapshot(payload) {
  return base64UrlEncode(JSON.stringify(payload));
}

export function decodeSnapshot(token) {
  if (!token) return null;
  try {
    const data = JSON.parse(base64UrlDecode(token));
    if (!data || typeof data.c !== 'string') return null;
    return data;
  } catch (_) {
    return null;
  }
}

function base64UrlEncode(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  const b64 = typeof btoa === 'function' ? btoa(binary) : Buffer.from(binary, 'binary').toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(token) {
  const clean = String(token).replace(/-/g, '+').replace(/_/g, '/');
  const pad = clean.length % 4 === 0 ? '' : '='.repeat(4 - (clean.length % 4));
  const b64 = clean + pad;
  const binary = typeof atob === 'function' ? atob(b64) : Buffer.from(b64, 'base64').toString('binary');
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/** 看配置特征猜语言。 */
export function guessFlavor(text) {
  const src = String(text ?? '');
  if (/<VirtualHost|<Directory|<IfModule/i.test(src)) return 'apache';
  if (/\b(http\s*\{|server\s*\{|location\s|upstream\s|proxy_pass)/.test(src)) return 'nginx';
  return '';
}