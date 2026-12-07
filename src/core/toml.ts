/**
 * A deliberately minimal TOML reader, just enough to parse poetry.lock
 * (tables, arrays of tables, basic/literal strings, integers, floats,
 * booleans and arrays of strings).
 *
 * This module lives in `src/core` and must stay pure: no DOM, no editor
 * APIs, no filesystem access.
 */

export type TomlTable = Record<string, unknown>;

class TomlParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TomlParseError';
  }
}

/** Parse a TOML document into nested plain objects/arrays. */
export function parseToml(text: string): TomlTable {
  const root: TomlTable = {};
  let current: TomlTable = root;
  const lines = text.split(/\r?\n/);
  let i = 0;

  while (i < lines.length) {
    const line = (lines[i] ?? '').trim();
    i++;
    if (line === '' || line.startsWith('#')) continue;

    if (line.startsWith('[[')) {
      const end = line.indexOf(']]');
      if (end === -1) throw new TomlParseError(`Unterminated [[table header: ${line}`);
      const path = line.slice(2, end).trim().split('.').map((s) => s.trim());
      current = descendArrayTable(root, path);
      continue;
    }

    if (line.startsWith('[')) {
      const end = line.indexOf(']');
      if (end === -1) throw new TomlParseError(`Unterminated table header: ${line}`);
      const path = line.slice(1, end).trim().split('.').map((s) => s.trim());
      current = descendTable(root, path);
      continue;
    }

    const eq = indexOfUnquoted(line, '=');
    if (eq === -1) throw new TomlParseError(`Expected key = value, got: ${line}`);
    const key = parseKey(line.slice(0, eq).trim());
    const rawValue = line.slice(eq + 1).trim();

    // Arrays may span multiple lines; consume until brackets balance.
    if (rawValue.startsWith('[')) {
      let buffer = rawValue;
      while (!bracketsBalanced(buffer) && i < lines.length) {
        buffer += `\n${lines[i] ?? ''}`;
        i++;
      }
      current[key] = parseArray(buffer);
    } else {
      current[key] = parseScalar(rawValue);
    }
  }

  return root;
}

function parseKey(raw: string): string {
  if (
    (raw.startsWith('"') && raw.endsWith('"')) ||
    (raw.startsWith("'") && raw.endsWith("'"))
  ) {
    return raw.slice(1, -1);
  }
  return raw;
}

function indexOfUnquoted(line: string, ch: string): number {
  let inString: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inString) {
      if (c === inString) inString = null;
    } else if (c === '"' || c === "'") {
      inString = c;
    } else if (c === ch) {
      return i;
    }
  }
  return -1;
}

function descendTable(root: TomlTable, path: readonly string[]): TomlTable {
  let table = root;
  for (const segment of path) {
    const existing = table[segment];
    if (existing === undefined) {
      const next: TomlTable = {};
      table[segment] = next;
      table = next;
    } else if (isPlainTable(existing)) {
      table = existing;
    } else if (Array.isArray(existing)) {
      // Dotted path through an array-of-tables, e.g. [package.dependencies]
      // after [[package]]: descend into the most recent array element.
      const last = existing[existing.length - 1];
      if (!isPlainTable(last)) {
        throw new TomlParseError(`Cannot descend into table segment: ${segment}`);
      }
      table = last;
    } else {
      throw new TomlParseError(`Cannot redefine table segment: ${segment}`);
    }
  }
  return table;
}

function descendArrayTable(root: TomlTable, path: readonly string[]): TomlTable {
  let table = root;
  for (let s = 0; s < path.length; s++) {
    const segment = path[s] as string;
    const existing = table[segment];
    if (s === path.length - 1) {
      if (existing === undefined) {
        const next: TomlTable = {};
        table[segment] = [next];
        return next;
      }
      if (!Array.isArray(existing)) {
        throw new TomlParseError(`Cannot redefine array-of-tables: ${segment}`);
      }
      const next: TomlTable = {};
      existing.push(next);
      return next;
    }
    if (existing === undefined) {
      const next: TomlTable[] = [];
      table[segment] = next;
      table = next as unknown as TomlTable;
    }
    if (!Array.isArray(table[segment])) {
      throw new TomlParseError(`Expected array-of-tables at: ${segment}`);
    }
    const arr = table[segment] as TomlTable[];
    const last = arr[arr.length - 1];
    if (last === undefined) {
      throw new TomlParseError(`Empty array-of-tables at: ${segment}`);
    }
    table = last;
  }
  return table;
}

function isPlainTable(value: unknown): value is TomlTable {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value)
  );
}

function parseScalar(raw: string): unknown {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw.startsWith('"')) return parseBasicString(raw);
  if (raw.startsWith("'")) {
    if (!raw.endsWith("'") || raw.length < 2) {
      throw new TomlParseError(`Unterminated literal string: ${raw}`);
    }
    return raw.slice(1, -1);
  }
  const asNumber = Number(raw);
  if (!Number.isNaN(asNumber) && /^[-+]?[0-9]/.test(raw)) return asNumber;
  throw new TomlParseError(`Unsupported TOML value: ${raw}`);
}

function parseBasicString(raw: string): string {
  if (!raw.endsWith('"') || raw.length < 2) {
    throw new TomlParseError(`Unterminated basic string: ${raw}`);
  }
  const body = raw.slice(1, -1);
  return body.replace(/\\(.)/g, (_m, ch: string) => {
    switch (ch) {
      case 'n':
        return '\n';
      case 't':
        return '\t';
      case 'r':
        return '\r';
      default:
        return ch;
    }
  });
}

function bracketsBalanced(raw: string): boolean {
  let depth = 0;
  let inString: string | null = null;
  for (const c of raw) {
    if (inString) {
      if (c === inString) inString = null;
    } else if (c === '"' || c === "'") {
      inString = c;
    } else if (c === '[') {
      depth++;
    } else if (c === ']') {
      depth--;
    }
  }
  return depth <= 0;
}

function parseArray(raw: string): unknown[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) {
    throw new TomlParseError(`Malformed array: ${trimmed}`);
  }
  const inner = trimmed.slice(1, -1).trim();
  if (inner === '') return [];
  const items: string[] = [];
  let depth = 0;
  let inString: string | null = null;
  let buffer = '';
  for (const c of inner) {
    if (inString) {
      buffer += c;
      if (c === inString) inString = null;
    } else if (c === '"' || c === "'") {
      inString = c;
      buffer += c;
    } else if (c === '[' || c === '{') {
      depth++;
      buffer += c;
    } else if (c === ']' || c === '}') {
      depth--;
      buffer += c;
    } else if (c === ',' && depth === 0) {
      items.push(buffer);
      buffer = '';
    } else {
      buffer += c;
    }
  }
  if (buffer.trim() !== '') items.push(buffer);
  return items.map((item) => parseScalar(item.trim()));
}