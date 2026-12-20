// A small YAML-subset parser for CloudFormation/SAM templates, so tests can
// check the real template (environment wiring, IAM, dependency cycles)
// without adding a YAML dependency. It supports exactly what
// backend/template.yaml uses: block maps and lists, flow maps and lists,
// quoted and plain scalars, folded (>) and literal (|) blocks, comments, and
// the short-form intrinsic tags !Ref, !GetAtt, !Sub, !If, !Equals, !Not,
// !Select, !Join, !Split, !FindInMap, !ImportValue, !Condition.
// Tags become { '!Ref': value }.

const TAGS = /^!(Ref|GetAtt|Sub|If|Equals|Not|Select|Join|Split|FindInMap|ImportValue|Condition|Base64|GetAZs|Cidr|And|Or)\b\s*/;

function stripComment(line) {
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === q) q = null; continue; }
    if (c === '"' || c === "'") q = c;
    else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i).replace(/\s+$/, '');
  }
  return line.replace(/\s+$/, '');
}

function scalar(s) {
  s = s.trim();
  const tag = TAGS.exec(s);
  if (tag) return { ['!' + tag[1]]: s.length > tag[0].length ? flowValue(s.slice(tag[0].length)) : null };
  if (s === '') return null;
  if (s[0] === "'") return s.slice(1, -1).replace(/''/g, "'");
  if (s[0] === '"') return JSON.parse(s);
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if (s === 'true' || s === 'false') return s === 'true';
  if (s === 'null' || s === '~') return null;
  return s;
}

// Parses a flow value: {a: b, c: [d, e]}, [..], or a scalar.
function flowValue(src) {
  let i = 0;
  const ws = () => { while (i < src.length && /\s/.test(src[i])) i++; };
  function value(stop) {
    ws();
    if (src[i] === '{') return map();
    if (src[i] === '[') return list();
    const tag = TAGS.exec(src.slice(i));
    if (tag) { i += tag[0].length; return { ['!' + tag[1]]: value(stop) }; }
    let q = null, start = i;
    for (; i < src.length; i++) {
      const c = src[i];
      if (q) { if (c === q) q = null; continue; }
      if (c === '"' || c === "'") { q = c; continue; }
      if (stop.includes(c)) break;
    }
    return scalar(src.slice(start, i));
  }
  function map() {
    i++; const out = {};
    for (;;) {
      ws();
      if (i >= src.length) throw new Error('unterminated flow map: ' + src);
      if (src[i] === '}') { i++; return out; }
      let start = i, q = null;
      for (; i < src.length; i++) {
        const c = src[i];
        if (q) { if (c === q) q = null; continue; }
        if (c === '"' || c === "'") q = c; else if (c === ':') break;
      }
      const k = scalar(src.slice(start, i)); i++;
      out[k] = value(',}');
      ws();
      if (src[i] === ',') i++;
    }
  }
  function list() {
    i++; const out = [];
    for (;;) {
      ws();
      if (i >= src.length) throw new Error('unterminated flow list: ' + src);
      if (src[i] === ']') { i++; return out; }
      out.push(value(',]'));
      ws();
      if (src[i] === ',') i++;
    }
  }
  const v = value('');
  return v;
}

export function parseYaml(text) {
  const lines = text.split('\n').map(l => ({ raw: l, s: stripComment(l) })).filter(l => l.s.trim() !== '');
  let pos = 0;
  const indentOf = s => s.length - s.trimStart().length;

  function block(indent) {
    if (pos >= lines.length) return null;
    const first = lines[pos].s;
    if (indentOf(first) < indent) return null;
    return first.trimStart().startsWith('- ') || first.trim() === '-' ? seq(indentOf(first)) : mapping(indentOf(first));
  }
  function folded(parentIndent, literal) {
    const out = [];
    while (pos < lines.length && indentOf(lines[pos].raw) > parentIndent) { out.push(lines[pos].raw.trim()); pos++; }
    return out.join(literal ? '\n' : ' ');
  }
  function inline(rest, indent) {
    if (rest === '' ) return block(indent + 1);
    if (rest === '>' || rest === '>-' || rest === '|' || rest === '|-') return folded(indent, rest[0] === '|');
    const tag = TAGS.exec(rest);
    if (tag && rest.length === tag[0].trimEnd().length) return { ['!' + tag[1]]: block(indent + 1) };
    return flowValue(rest);
  }
  function mapping(indent) {
    const out = {};
    while (pos < lines.length) {
      const s = lines[pos].s;
      const ind = indentOf(s);
      if (ind < indent) break;
      if (ind > indent) throw new Error('bad indent at: ' + s);
      const t = s.trim();
      if (t.startsWith('- ')) break;
      const m = /^((?:'[^']*'|"[^"]*"|[^:])+):(?:\s+(.*))?$/.exec(t);
      if (!m) throw new Error('not a mapping line: ' + s);
      pos++;
      out[scalar(m[1])] = inline((m[2] || '').trim(), ind);
    }
    return out;
  }
  function seq(indent) {
    const out = [];
    while (pos < lines.length) {
      const s = lines[pos].s;
      const ind = indentOf(s);
      if (ind < indent || !s.trim().startsWith('-')) break;
      const rest = s.trim().slice(1).trim();
      if (rest === '') { pos++; out.push(block(ind + 1)); continue; }
      if (/^((?:'[^']*'|"[^"]*"|[^:{[])+):(\s|$)/.test(rest) && !rest.startsWith('{') && !TAGS.test(rest)) {
        // "- key: value" starts a mapping whose keys are indented at ind + 2.
        lines[pos] = { raw: lines[pos].raw, s: ' '.repeat(ind + 2) + rest };
        out.push(mapping(ind + 2));
      } else { pos++; out.push(flowValue(rest)); }
    }
    return out;
  }
  return mapping(0);
}

// Logical ids a value refers to (Ref, GetAtt, ${X} / ${X.Attr} in Sub).
export function refsOf(v, out = new Set()) {
  if (Array.isArray(v)) v.forEach(x => refsOf(x, out));
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (k === '!Ref' && typeof x === 'string') out.add(x);
      else if (k === '!GetAtt') out.add(String(Array.isArray(x) ? x[0] : x).split('.')[0]);
      else if (k === '!Sub') {
        const str = Array.isArray(x) ? x[0] : x;
        for (const m of String(str).matchAll(/\$\{([A-Za-z0-9]+)(?:\.[A-Za-z0-9.]+)?\}/g)) out.add(m[1]);
        if (Array.isArray(x)) refsOf(x[1], out);
      } else refsOf(x, out);
    }
  }
  return out;
}

// Returns a dependency cycle among resources, or null.
export function findCycle(template) {
  const res = template.Resources || {};
  const ids = new Set(Object.keys(res));
  const edges = new Map();
  for (const [id, r] of Object.entries(res)) {
    const deps = new Set([...refsOf(r)].filter(x => ids.has(x) && x !== id));
    for (const d of [].concat(r.DependsOn || [])) deps.add(d);
    edges.set(id, deps);
  }
  const state = new Map();
  const stack = [];
  function visit(n) {
    if (state.get(n) === 2) return null;
    if (state.get(n) === 1) return stack.slice(stack.indexOf(n)).concat(n);
    state.set(n, 1); stack.push(n);
    for (const d of edges.get(n) || []) { const c = visit(d); if (c) return c; }
    stack.pop(); state.set(n, 2);
    return null;
  }
  for (const id of ids) { const c = visit(id); if (c) return c; }
  return null;
}
