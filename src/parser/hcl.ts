import type { BlockKind, TfBlock } from '../graph/types';

/*
 * A small, dependency-free HCL scanner. It does not evaluate anything: it finds
 * top-level blocks, splits their attributes, and extracts the *code* part of
 * expressions (string literals contribute only their `${...}` interpolations,
 * comments contribute nothing) so references can be found reliably.
 */

const IDENT = /[A-Za-z_][A-Za-z0-9_-]*/y;
const HEREDOC = /<<-?([A-Za-z_][A-Za-z0-9_]*)[ \t]*\r?\n/y;

function isSpaceAt(src: string, i: number): boolean {
  const c = src.charCodeAt(i);
  if (c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12) return true;
  return c > 127 && /\s/.test(src[i]);
}

interface Heredoc {
  bodyStart: number;
  bodyEnd: number;
  /** Index of the newline that ends the terminator line (or end of input). */
  end: number;
}

function heredocAt(src: string, i: number): Heredoc | null {
  if (src[i] !== '<' || src[i + 1] !== '<') return null;
  HEREDOC.lastIndex = i;
  const m = HEREDOC.exec(src);
  if (!m) return null;
  const id = m[1];
  const bodyStart = i + m[0].length;
  let p = bodyStart;
  while (p <= src.length) {
    let eol = src.indexOf('\n', p);
    if (eol === -1) eol = src.length;
    if (src.slice(p, eol).replace(/\r$/, '').trim() === id) return { bodyStart, bodyEnd: p, end: eol };
    if (eol >= src.length) break;
    p = eol + 1;
  }
  return { bodyStart, bodyEnd: src.length, end: src.length };
}

/** If a comment starts at i, return the index just past it (a `#`/`//` comment stops before the newline); else -1. */
function skipComment(src: string, i: number): number {
  const c = src[i];
  if (c === '#' || (c === '/' && src[i + 1] === '/')) {
    const e = src.indexOf('\n', i);
    return e === -1 ? src.length : e;
  }
  if (c === '/' && src[i + 1] === '*') {
    const e = src.indexOf('*/', i + 2);
    return e === -1 ? src.length : e + 2;
  }
  return -1;
}

/** `i` is at the opening quote; returns the index just past the closing quote. */
function skipString(src: string, i: number): number {
  let p = i + 1;
  while (p < src.length) {
    const c = src[p];
    if (c === '\\') {
      p += 2;
      continue;
    }
    if (c === '"') return p + 1;
    if ((c === '$' || c === '%') && src[p + 1] === c && src[p + 2] === '{') {
      p += 3; // escaped `$${` / `%%{` is literal text
      continue;
    }
    if ((c === '$' || c === '%') && src[p + 1] === '{') {
      p = skipBraces(src, p + 1);
      continue;
    }
    p++;
  }
  return src.length;
}

/** `i` is at `{`; returns the index just past the matching `}`. */
function skipBraces(src: string, i: number): number {
  let depth = 0;
  let p = i;
  while (p < src.length) {
    const c = src[p];
    if (c === '"') {
      p = skipString(src, p);
      continue;
    }
    const cm = skipComment(src, p);
    if (cm !== -1) {
      p = cm;
      continue;
    }
    const h = heredocAt(src, p);
    if (h) {
      p = h.end;
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return p + 1;
    }
    p++;
  }
  return src.length;
}

/** End of an attribute expression: the newline at nesting depth 0 (or the closing brace of the enclosing block). */
function scanExprEnd(src: string, start: number): number {
  let depth = 0;
  let p = start;
  while (p < src.length) {
    const c = src[p];
    if (c === '"') {
      p = skipString(src, p);
      continue;
    }
    const cm = skipComment(src, p);
    if (cm !== -1) {
      p = cm;
      continue;
    }
    const h = heredocAt(src, p);
    if (h) {
      p = h.end;
      continue;
    }
    if (c === '{' || c === '[' || c === '(') depth++;
    else if (c === '}' || c === ']' || c === ')') {
      if (depth === 0) return p;
      depth--;
    } else if (c === '\n' && depth === 0) return p;
    p++;
  }
  return src.length;
}

/**
 * Reduce HCL source to the parts that are code: everything outside strings and comments,
 * plus the inside of `${...}` / `%{...}` interpolations in strings and heredocs.
 */
export function codeOnly(src: string): string {
  let out = '';
  const emitTemplate = (text: string, escapes: boolean) => {
    let q = 0;
    while (q < text.length) {
      const c = text[q];
      if (escapes && c === '\\') {
        q += 2;
        continue;
      }
      if ((c === '$' || c === '%') && text[q + 1] === c && text[q + 2] === '{') {
        q += 3;
        continue;
      }
      if ((c === '$' || c === '%') && text[q + 1] === '{') {
        const e = skipBraces(text, q + 1);
        out += ' ' + codeOnly(text.slice(q + 2, e - 1)) + ' ';
        q = e;
        continue;
      }
      q++;
    }
  };

  let p = 0;
  let runStart = 0;
  const flushRun = (end: number) => {
    if (end > runStart) out += src.slice(runStart, end);
  };
  while (p < src.length) {
    const c = src[p];
    if (c === '"') {
      flushRun(p);
      const e = skipString(src, p);
      emitTemplate(src.slice(p + 1, Math.max(p + 1, e - 1)), true);
      p = e;
      runStart = p;
      continue;
    }
    const cm = skipComment(src, p);
    if (cm !== -1) {
      flushRun(p);
      p = cm;
      runStart = p;
      continue;
    }
    if (c === '<') {
      const h = heredocAt(src, p);
      if (h) {
        flushRun(p);
        emitTemplate(src.slice(h.bodyStart, h.bodyEnd), false);
        out += '\n';
        p = h.end;
        runStart = p;
        continue;
      }
    }
    p++;
  }
  flushRun(src.length);
  return out;
}

const RESERVED = new Set(['data', 'module', 'var', 'local', 'each', 'self', 'path', 'terraform', 'count']);
const RE_DATA = /(?<![\w.-])data\.([A-Za-z_]\w*)\.([A-Za-z_][\w-]*)/g;
const RE_MODULE = /(?<![\w.-])module\.([A-Za-z_][\w-]*)/g;
const RE_MODULE_OUT = /(?<![\w.-])module\.([A-Za-z_][\w-]*)\.([A-Za-z_][\w-]*)/g;
const RE_VAR = /(?<![\w.-])var\.([A-Za-z_][\w-]*)/g;
const RE_LOCAL = /(?<![\w.-])local\.([A-Za-z_][\w-]*)/g;
const RE_RES = /(?<![\w.-])([a-z][a-z0-9_]*)\.([A-Za-z_][\w-]*)/g;

/** Candidate addresses mentioned in already-extracted code. Unknown ones are dropped later, in buildGraph. */
export function extractRefs(code: string): string[] {
  const out = new Set<string>();
  for (const m of code.matchAll(RE_DATA)) out.add(`data.${m[1]}.${m[2]}`);
  for (const m of code.matchAll(RE_MODULE)) out.add(`module.${m[1]}`);
  for (const m of code.matchAll(RE_VAR)) out.add(`var.${m[1]}`);
  for (const m of code.matchAll(RE_LOCAL)) out.add(`local.${m[1]}`);
  for (const m of code.matchAll(RE_RES)) if (!RESERVED.has(m[1])) out.add(`${m[1]}.${m[2]}`);
  return [...out];
}

export function extractModuleOutputRefs(code: string): string[] {
  const out = new Set<string>();
  for (const m of code.matchAll(RE_MODULE_OUT)) out.add(`module.${m[1]}.${m[2]}`);
  return [...out];
}

interface Attr {
  key: string;
  expr: string;
  start: number; // offset of the key within the body
  end: number; // offset just past the expression within the body
}

export function splitAttributes(body: string): Attr[] {
  const attrs: Attr[] = [];
  const n = body.length;
  let p = 0;
  while (p < n) {
    if (isSpaceAt(body, p)) {
      p++;
      continue;
    }
    const cm = skipComment(body, p);
    if (cm !== -1) {
      p = cm;
      continue;
    }
    IDENT.lastIndex = p;
    const m = IDENT.exec(body);
    if (!m) {
      p++;
      continue;
    }
    let q = p + m[0].length;
    while (body[q] === ' ' || body[q] === '\t') q++;
    if (body[q] === '=' && body[q + 1] !== '=' && body[q + 1] !== '>') {
      const end = scanExprEnd(body, q + 1);
      attrs.push({ key: m[0], expr: body.slice(q + 1, end).trim(), start: p, end });
      p = end;
      continue;
    }
    // A nested block (possibly with labels): skip over its braces.
    const nl = body.indexOf('\n', q);
    const lineEnd = nl === -1 ? n : nl;
    const ob = body.indexOf('{', q);
    p = ob !== -1 && ob < lineEnd ? skipBraces(body, ob) : q;
  }
  return attrs;
}

function collectNestedAttrs(body: string, prefix = '', depth = 0, out: Record<string, string> = {}): Record<string, string> {
  if (depth >= 8) return out;
  const n = body.length;
  const seenBlocks = new Map<string, number>();
  let p = 0;

  while (p < n) {
    if (isSpaceAt(body, p)) {
      p++;
      continue;
    }
    const cm = skipComment(body, p);
    if (cm !== -1) {
      p = cm;
      continue;
    }
    IDENT.lastIndex = p;
    const m = IDENT.exec(body);
    if (!m) {
      p++;
      continue;
    }
    const key = m[0];
    let q = p + key.length;
    while (body[q] === ' ' || body[q] === '\t') q++;
    if (body[q] === '=' && body[q + 1] !== '=' && body[q + 1] !== '>') {
      const end = scanExprEnd(body, q + 1);
      if (prefix) {
        out[`${prefix}.${key}`] = clip(body.slice(q + 1, end).trim());
      }
      p = end;
      continue;
    }

    const labels: string[] = [];
    for (;;) {
      while (body[q] === ' ' || body[q] === '\t') q++;
      if (body[q] === '"') {
        const e = skipString(body, q);
        labels.push(body.slice(q + 1, e - 1));
        q = e;
        continue;
      }
      IDENT.lastIndex = q;
      const lm = IDENT.exec(body);
      if (lm) {
        labels.push(lm[0]);
        q += lm[0].length;
        continue;
      }
      break;
    }

    if (body[q] === '{') {
      const end = skipBraces(body, q);
      const inner = body.slice(q + 1, end - 1);
      const baseSeg = labels.length ? `${key}[${labels.join('.')}]` : key;
      const count = (seenBlocks.get(baseSeg) ?? 0) + 1;
      seenBlocks.set(baseSeg, count);
      const seg = count === 1 ? baseSeg : `${baseSeg}#${count}`;
      const nextPrefix = prefix ? `${prefix}.${seg}` : seg;
      collectNestedAttrs(inner, nextPrefix, depth + 1, out);
      p = end;
      continue;
    }
    p = Math.max(q, p + 1);
  }
  return out;
}

function lineIndexer(src: string): (idx: number) => number {
  const nl: number[] = [];
  for (let i = 0; i < src.length; i++) if (src.charCodeAt(i) === 10) nl.push(i);
  return (idx) => {
    let lo = 0;
    let hi = nl.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (nl[mid] < idx) lo = mid + 1;
      else hi = mid;
    }
    return lo + 1;
  };
}

export const clipExpr = (s: string) => {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > 300 ? flat.slice(0, 300) + '…' : flat;
};
const clip = clipExpr;
const unquote = (s: string) => s.replace(/^"(.*)"$/s, '$1');

/** Collapse non-string whitespace and drop comments so formatting-only edits don't look like changes. */
function canonicalBody(src: string): string {
  let out = '';
  let space = false;
  let p = 0;
  let runStart = -1;
  const flushRun = (end: number) => {
    if (runStart !== -1 && end > runStart) {
      if (space && out) out += ' ';
      space = false;
      out += src.slice(runStart, end);
    }
    runStart = -1;
  };
  while (p < src.length) {
    const c = src[p];
    if (c === '"') {
      flushRun(p);
      const e = skipString(src, p);
      if (space && out) out += ' ';
      space = false;
      out += src.slice(p, e);
      p = e;
      continue;
    }
    const cm = skipComment(src, p);
    if (cm !== -1) {
      flushRun(p);
      space = true;
      p = cm;
      continue;
    }
    if (c === '<') {
      const h = heredocAt(src, p);
      if (h) {
        flushRun(p);
        if (space && out) out += ' ';
        space = false;
        out += src.slice(p, h.end);
        p = h.end;
        continue;
      }
    }
    if (isSpaceAt(src, p)) {
      flushRun(p);
      space = true;
      p++;
      continue;
    }
    if (runStart === -1) runStart = p;
    p++;
  }
  flushRun(src.length);
  return out;
}

function hashBody(src: string): string {
  const norm = canonicalBody(src);
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < norm.length; i++) {
    const ch = norm.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16)}:${h2.toString(16)}`;
}

export interface ParsedTfFile {
  blocks: TfBlock[];
  configRefs: string[];
}

export function parseTerraform(src: string, file: string, dir: string): TfBlock[] {
  return parseTerraformFile(src, file, dir).blocks;
}

export function parseTerraformFile(src: string, file: string, dir: string): ParsedTfFile {
  const blocks: TfBlock[] = [];
  const configRefs = new Set<string>();
  const lineOf = lineIndexer(src);
  const n = src.length;
  let p = 0;

  while (p < n) {
    if (isSpaceAt(src, p)) {
      p++;
      continue;
    }
    const cm = skipComment(src, p);
    if (cm !== -1) {
      p = cm;
      continue;
    }
    IDENT.lastIndex = p;
    const m = IDENT.exec(src);
    if (!m) {
      p++;
      continue;
    }
    const keyword = m[0];
    let q = p + keyword.length;

    const labels: string[] = [];
    for (;;) {
      while (src[q] === ' ' || src[q] === '\t') q++;
      if (src[q] === '"') {
        const e = skipString(src, q);
        labels.push(src.slice(q + 1, e - 1));
        q = e;
        continue;
      }
      IDENT.lastIndex = q;
      const lm = IDENT.exec(src);
      if (lm) {
        labels.push(lm[0]);
        q += lm[0].length;
        continue;
      }
      break;
    }

    if (src[q] === '=') {
      p = scanExprEnd(src, q + 1); // top-level attribute (not valid in .tf, but be tolerant)
      continue;
    }
    if (src[q] !== '{') {
      p = Math.max(q, p + 1);
      continue;
    }

    const end = skipBraces(src, q);
    const body = src.slice(q + 1, end - 1);
    const startLine = lineOf(p);
    const endLine = lineOf(end - 1);
    p = end;

    if (keyword === 'locals') {
      for (const a of splitAttributes(body)) {
        const code = codeOnly(a.expr);
        const modOuts = extractModuleOutputRefs(code);
        blocks.push({
          id: `local.${a.key}`,
          kind: 'local',
          name: a.key,
          dir,
          file,
          line: lineOf(q + 1 + a.start),
          endLine: lineOf(q + 1 + Math.max(a.start, a.end - 1)),
          attrs: { [a.key]: clip(a.expr) },
          refs: extractRefs(code),
          moduleOutputRefs: modOuts.length ? modOuts : undefined,
          dependsOn: [],
          bodyHash: hashBody(a.expr),
        });
      }
      continue;
    }

    let kind: BlockKind;
    let id: string;
    let type: string | undefined;
    let name: string;
    if (keyword === 'resource' && labels.length >= 2) {
      [kind, type, name] = ['resource', labels[0], labels[1]];
      id = `${type}.${name}`;
    } else if (keyword === 'data' && labels.length >= 2) {
      [kind, type, name] = ['data', labels[0], labels[1]];
      id = `data.${type}.${name}`;
    } else if (keyword === 'module' && labels.length >= 1) {
      [kind, name] = ['module', labels[0]];
      id = `module.${name}`;
    } else if (keyword === 'variable' && labels.length >= 1) {
      [kind, name] = ['variable', labels[0]];
      id = `var.${name}`;
    } else if (keyword === 'output' && labels.length >= 1) {
      [kind, name] = ['output', labels[0]];
      id = `output.${name}`;
    } else {
      for (const r of extractRefs(codeOnly(body))) configRefs.add(r);
      continue; // terraform, provider, moved, import, check, ... are not graph nodes
    }

    const attrs = splitAttributes(body);
    const attrMap: Record<string, string> = {};
    for (const a of attrs) attrMap[a.key] = clip(a.expr);
    const nestedAttrs = collectNestedAttrs(body);
    const dep = attrs.find((a) => a.key === 'depends_on');
    const sourceAttr = attrs.find((a) => a.key === 'source');
    const exprCode = codeOnly(dep ? body.slice(0, dep.start) + body.slice(dep.end) : body);
    const modOuts = extractModuleOutputRefs(exprCode);

    blocks.push({
      id,
      kind,
      type,
      name,
      dir,
      file,
      line: startLine,
      endLine,
      attrs: attrMap,
      nestedAttrs: Object.keys(nestedAttrs).length ? nestedAttrs : undefined,
      // depends_on is analysed separately so those edges can be drawn as explicit dependencies
      refs: extractRefs(exprCode),
      moduleOutputRefs: modOuts.length ? modOuts : undefined,
      dependsOn: dep ? extractRefs(codeOnly(dep.expr)) : [],
      multi: attrs.some((a) => a.key === 'for_each') ? 'for_each' : attrs.some((a) => a.key === 'count') ? 'count' : undefined,
      source: kind === 'module' && sourceAttr ? unquote(sourceAttr.expr) : undefined,
      bodyHash: hashBody(body),
    });
  }
  return { blocks, configRefs: [...configRefs] };
}
