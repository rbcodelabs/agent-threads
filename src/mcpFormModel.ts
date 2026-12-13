/**
 * The Add/Edit MCP server form's rules, kept pure (no DOM, no Obsidian) so they are unit-tested: turning key/value rows
 * into the stored record, spotting `${SECRET}` references that are not registered, and the per-field required checks.
 */
export interface KvRow { name: string; value: string }

/** Rows to the stored record. Blank rows are ignored; a value without a name, or a repeated name, is reported. */
export function kvRowsToRecord(rows: readonly KvRow[]): { record: Record<string, string>; errors: string[] } {
  const record: Record<string, string> = {};
  const errors: string[] = [];
  for (const row of rows) {
    const name = row.name.trim();
    if (!name && !row.value) continue;
    if (!name) { errors.push('A value needs a name.'); continue; }
    if (Object.prototype.hasOwnProperty.call(record, name)) { errors.push(`"${name}" appears twice.`); continue; }
    record[name] = row.value;
  }
  return { record, errors };
}

/** Names referenced as `${NAME}` anywhere in a value. */
export function secretRefs(value: string): string[] {
  const out: string[] = [];
  for (const m of value.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) if (!out.includes(m[1]!)) out.push(m[1]!);
  return out;
}

/** References in `value` that are neither a registered secret nor an environment variable. */
export function missingSecretRefs(value: string, known: Readonly<Record<string, unknown>>): string[] {
  return secretRefs(value).filter((n) => known[n] === undefined);
}

/** An env/header name goes into a process environment or an HTTP header: keep it to what both accept. */
export function validateKvName(name: string, kind: 'env' | 'header'): string | undefined {
  const n = name.trim();
  if (!n) return undefined;
  if (kind === 'env') return /^[A-Za-z_][A-Za-z0-9_]*$/.test(n) ? undefined : 'Use letters, digits and underscores, not starting with a digit.';
  return /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(n) ? undefined : 'Not a valid header name.';
}

export function validateRemoteUrl(raw: string): string | undefined {
  const url = raw.trim();
  if (!url) return 'URL is required.';
  let parsed: URL;
  try { parsed = new URL(url); } catch { return 'Enter a full URL, for example https://example.com/mcp'; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'The URL must start with http:// or https://';
  if (parsed.username || parsed.password) return 'Put credentials in a header, not in the URL.';
  return undefined;
}

export function validateStdioForm(f: { name: string; command: string }): { name?: string; command?: string } {
  return {
    ...(f.name.trim() ? {} : { name: 'Name is required.' }),
    ...(f.command.trim() ? {} : { command: 'Command is required.' }),
  };
}

export function validateRemoteForm(f: { name: string; url: string }): { name?: string; url?: string } {
  const url = validateRemoteUrl(f.url);
  return { ...(f.name.trim() ? {} : { name: 'Name is required.' }), ...(url ? { url } : {}) };
}
