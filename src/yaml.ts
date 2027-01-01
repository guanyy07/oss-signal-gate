/**
 * Minimal YAML subset parser for `.signal-gate.yml` — zero dependencies.
 *
 * Supported (everything a signal-gate config needs, nothing more):
 *   key: value            scalars: strings, numbers, true/false, null
 *   key:                  nested mapping (indented)
 *     nested: value
 *   key:                  block sequence of scalars
 *     - item
 *   key:                  block sequence of mappings (per-path rules)
 *     - pattern: "docs/**"
 *       require_tests: false
 *   key: [a, b]           flow sequence
 *   key: {a: 1, b: 2}     flow mapping
 *   # comments, 'single' and "double" quoted strings
 *
 * Deliberately rejected with a line-numbered error: tabs, anchors/aliases,
 * block scalars (| >), tags, multi-document files, duplicate keys, and
 * inconsistent indentation. A config file is operator input; failing loud
 * beats guessing. If you need full YAML, use the JSON config instead.
 */
export class YamlError extends Error {}

interface Line {
  indent: number;
  text: string;
  no: number;
}

function stripComment(raw: string): string {
  let quote: string | null = null;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quote) {
      if (c === quote && raw[i - 1] !== "\\") quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "#" && (i === 0 || /\s/.test(raw[i - 1]))) return raw.slice(0, i);
  }
  return raw;
}

function toLines(text: string): Line[] {
  const lines: Line[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    if (raw.includes("\t")) throw new YamlError(`line ${i + 1}: tabs are not supported; indent with spaces.`);
    const stripped = stripComment(raw).replace(/\s+$/, "");
    if (stripped.trim() === "") return;
    if (stripped.trim() === "---" || stripped.trim() === "...")
      throw new YamlError(`line ${i + 1}: multi-document YAML is not supported in .signal-gate.yml.`);
    const indent = stripped.length - stripped.trimStart().length;
    lines.push({ indent, text: stripped.trim(), no: i + 1 });
  });
  return lines;
}

function parseScalar(raw: string, no: number): unknown {
  const v = raw.trim();
  if (v === "" || v === "~" || v === "null") return null;
  if (v === "true") return true;
  if (v === "false") return false;
  if (/^-?\d+$/.test(v)) return Number(v);
  if (/^-?(\d+\.\d*|\.\d+)([eE][-+]?\d+)?$/.test(v)) return Number(v);
  if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
    try { return JSON.parse(v); }
    catch { throw new YamlError(`line ${no}: invalid double-quoted string ${v}.`); }
  }
  if (v.startsWith("'") && v.endsWith("'") && v.length >= 2)
    return v.slice(1, -1).replace(/''/g, "'");
  if (/^[&*!|>@`]/.test(v))
    throw new YamlError(`line ${no}: YAML anchors/tags/block scalars are not supported in .signal-gate.yml (got "${v}"). Use plain values or the JSON config.`);
  if (v.startsWith("[") || v.startsWith("{")) return parseFlow(v, no);
  return v;
}

/** Split flow content on top-level commas (quotes/brackets aware). */
function splitFlow(inner: string, no: number): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let cur = "";
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (quote) {
      cur += c;
      if (c === quote && inner[i - 1] !== "\\") quote = null;
    } else if (c === '"' || c === "'") { quote = c; cur += c; }
    else if (c === "[" || c === "{") { depth++; cur += c; }
    else if (c === "]" || c === "}") { depth--; cur += c; }
    else if (c === "," && depth === 0) { parts.push(cur); cur = ""; }
    else cur += c;
  }
  if (quote || depth !== 0) throw new YamlError(`line ${no}: unbalanced flow collection.`);
  if (cur.trim() !== "") parts.push(cur);
  return parts;
}

function parseFlow(v: string, no: number): unknown {
  if (v.startsWith("[")) {
    if (!v.endsWith("]")) throw new YamlError(`line ${no}: flow sequence must end with "]" on the same line.`);
    const inner = v.slice(1, -1).trim();
    return inner === "" ? [] : splitFlow(inner, no).map((p) => parseScalar(p, no));
  }
  if (!v.endsWith("}")) throw new YamlError(`line ${no}: flow mapping must end with "}" on the same line.`);
  const inner = v.slice(1, -1).trim();
  const out: Record<string, unknown> = {};
  if (inner === "") return out;
  for (const part of splitFlow(inner, no)) {
    const m = /^([^:]+):\s*(.*)$/.exec(part.trim());
    if (!m) throw new YamlError(`line ${no}: expected "key: value" in flow mapping, got "${part.trim()}".`);
    const key = String(parseScalar(m[1].trim(), no));
    if (key in out) throw new YamlError(`line ${no}: duplicate key "${key}".`);
    out[key] = parseScalar(m[2], no);
  }
  return out;
}

const KEY_RE = /^([A-Za-z0-9_.-]+):(?:\s+(.*))?$/;

function parseBlock(lines: Line[], start: number, indent: number): [unknown, number] {
  if (start >= lines.length) return [null, start];
  const first = lines[start];
  if (first.indent < indent) return [null, start];
  if (first.indent > indent)
    throw new YamlError(`line ${first.no}: unexpected indentation (expected ${indent} spaces, got ${first.indent}).`);

  if (first.text.startsWith("- ") || first.text === "-") {
    const items: unknown[] = [];
    let i = start;
    while (i < lines.length && lines[i].indent === indent &&
           (lines[i].text.startsWith("- ") || lines[i].text === "-")) {
      const rest = lines[i].text.slice(1).trim();
      if (rest === "") {
        // Nested block under the dash.
        const [value, next] = parseBlock(lines, i + 1, indent + 2);
        items.push(value);
        i = next;
      } else if (KEY_RE.test(rest) && !rest.startsWith("[") && !rest.startsWith("{")) {
        // Sequence of mappings: "- pattern: ..." with the mapping's
        // remaining keys indented to align under the first key
        // (dash indent + 2). Collect this item's lines — the first key
        // as a virtual line at that indent, plus every following line
        // indented past the dash — and parse them as one mapping.
        const itemIndent = indent + 2;
        const sub: Line[] = [{ indent: itemIndent, text: rest, no: lines[i].no }];
        let j = i + 1;
        while (j < lines.length && lines[j].indent > indent) sub.push(lines[j++]);
        const [value, next] = parseBlock(sub, 0, itemIndent);
        if (next < sub.length)
          throw new YamlError(`line ${sub[next].no}: unexpected indentation in sequence item.`);
        items.push(value);
        i = j;
      } else {
        items.push(parseScalar(rest, lines[i].no));
        i++;
      }
    }
    return [items, i];
  }

  const out: Record<string, unknown> = {};
  let i = start;
  while (i < lines.length && lines[i].indent === indent) {
    const line = lines[i];
    const m = KEY_RE.exec(line.text);
    if (!m)
      throw new YamlError(`line ${line.no}: expected "key: value", got "${line.text}".`);
    const key = m[1];
    if (key in out) throw new YamlError(`line ${line.no}: duplicate key "${key}".`);
    if (m[2] !== undefined && m[2] !== "") {
      out[key] = parseScalar(m[2], line.no);
      i++;
    } else if (i + 1 < lines.length && lines[i + 1].indent > indent) {
      const [value, next] = parseBlock(lines, i + 1, lines[i + 1].indent);
      out[key] = value;
      i = next;
    } else {
      out[key] = null;
      i++;
    }
  }
  if (i < lines.length && lines[i].indent > indent)
    throw new YamlError(`line ${lines[i].no}: unexpected indentation.`);
  return [out, i];
}

/** Parse the supported YAML subset. Throws YamlError with a line number. */
export function parseYamlSubset(text: string): unknown {
  const lines = toLines(text);
  if (lines.length === 0) return {};
  const [value, next] = parseBlock(lines, 0, lines[0].indent);
  if (next < lines.length)
    throw new YamlError(`line ${lines[next].no}: unexpected content "${lines[next].text}".`);
  return value;
}
