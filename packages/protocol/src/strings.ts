// Linear-time replacements for regular expressions such as /\/+$/ or /[?#].*$/. Those backtrack quadratically on long
// runs of the same character (a URL of many slashes, a line of many spaces), and their input comes from API callers or
// from files an agent wrote: a long string could block the server's event loop.

/** Removes every `char` (one character) at the end of the text. */
export function trimTrailing(text: string, char: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === char) end--;
  return end === text.length ? text : text.slice(0, end);
}

/** The text up to (excluding) the first of the given characters. */
export function cutAtAny(text: string, chars: string): string {
  for (let i = 0; i < text.length; i++) if (chars.includes(text[i]!)) return text.slice(0, i);
  return text;
}

/** The text without a trailing " # comment" (a `#` that follows whitespace) and without the whitespace before it. */
export function stripInlineComment(text: string): string {
  for (let i = text.indexOf('#'); i > 0; i = text.indexOf('#', i + 1)) {
    if (/\s/.test(text[i - 1]!)) return text.slice(0, i).trimEnd();
  }
  return text;
}

/** Removes a Markdown code fence (```json … ```) around the text, if there is one. */
export function stripCodeFence(text: string): string {
  let out = text.trim();
  if (out.startsWith('```')) out = out.slice(3).replace(/^json/, '').trimStart();
  if (out.endsWith('```')) out = out.slice(0, -3).trimEnd();
  return out;
}

/** Splits a command line into arguments, respecting single/double quotes and backslash escapes. */
export function splitCommand(input: string): string[] {
  const out: string[] = [];
  let cur = '';
  let hasToken = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      // In double quotes a backslash only escapes $ ` " \ and newline (POSIX); before anything else it stays.
      else if (ch === '\\' && quote === '"' && i + 1 < input.length && '$`"\\\n'.includes(input[i + 1]!)) cur += input[++i];
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
    } else if (ch === '\\' && i + 1 < input.length) {
      cur += input[++i];
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) out.push(cur);
      cur = '';
      hasToken = false;
    } else {
      cur += ch;
      hasToken = true;
    }
  }
  if (hasToken) out.push(cur);
  return out;
}

/** Inverse of splitCommand, quoting arguments only when needed. */
export function joinCommand(args: string[]): string {
  return args
    .map((a) => (a === '' ? "''" : /[\s"'\\$`]/.test(a) ? `'${a.replace(/'/g, `'\\''`)}'` : a))
    .join(' ');
}
