/**
 * Redact secrets before anything is written to an artifact, report or log.
 * Patterns cover common token formats plus values of environment variables that look secret.
 */
const PATTERNS: RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{10,}/g,
  /sk-[A-Za-z0-9_-]{20,}/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /xox[abprs]-[A-Za-z0-9-]{10,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  // An assignment (`token=...`, as in query strings, env files and flags) always holds a value, however short.
  /\b(?:password|passwd|secret|token|api[_-]?key|authorization|auth)=["']?(?!(?:Bearer|Basic|Token|Digest)\s)[^\s"'&]+/gi,
  /\b(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*["']?[^\s"']{6,}/gi,
  // `authorization: ...` / `auth: ...` only with a credential-like value (12+ characters, no spaces).
  /\b(?:authorization|auth)\s*[:=]\s*["']?[^\s"']{12,}/gi,
];

/** Secrets that keep their surroundings: URL credentials (`https://user:pass@host`) and HTTP auth schemes. */
const KEEP_PREFIX: [RegExp, string][] = [
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[REDACTED]@'],
  // In an Authorization header the value is a credential whatever its shape.
  [/(\bauthorization\s*[:=]\s*["']?(?:Bearer|Basic|Token|Digest)\s+)[^\s"']+/gi, '$1[REDACTED]'],
  // Bearer values are opaque tokens of any shape; prose rarely puts a 16+ character word after "Bearer".
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{16,}/g, '$1 [REDACTED]'],
  // Basic and Token only with credential-shaped values (long, with a digit), so "Basic authentication" stays readable.
  [/\b(Basic|Token)\s+(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{16,}/g, '$1 [REDACTED]'],
];

/** Command-line flags whose next argument is a secret (`--token abc`). */
const SECRET_FLAG = /^--?(?:token|password|passwd|secret|api[-_]?key|authorization|auth|credentials?)$/i;

/** Arguments of a command with the values of secret flags replaced, then each argument redacted. */
export function redactArgs(args: string[], env: NodeJS.ProcessEnv = process.env): string[] {
  return args.map((arg, i) => (i > 0 && SECRET_FLAG.test(args[i - 1] ?? '') ? REDACTED : redact(arg, env)));
}

const SECRET_ENV = /(TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY|CREDENTIAL)/i;

export const REDACTED = '[REDACTED]';

/** The fewest characters a secret environment value has to be taken for one. */
const SECRET_VALUE_MIN_LENGTH = 8;

function secretValues(env: NodeJS.ProcessEnv): string[] {
  const values: string[] = [];

  for (const [name, value] of Object.entries(env)) {
    if (value && value.length >= SECRET_VALUE_MIN_LENGTH && SECRET_ENV.test(name)) values.push(value);
  }

  return values;
}

/**
 * Every pattern below needs one of these substrings, so a text with none of them (and no secret value) is returned
 * as is without running each pattern over it.
 */
const MAY_HOLD_SECRET =
  /sk-|gh[pousr]_|github_pat_|AKIA|xox[abprs]-|-----BEGIN|passw|secret|token|api[_-]?key|auth|:\/\/|bearer|basic/i;

function redactWith(text: string, secrets: string[]): string {
  let out = text;

  for (const value of secrets) if (out.includes(value)) out = out.split(value).join(REDACTED);

  if (!MAY_HOLD_SECRET.test(out)) return out;

  for (const [pattern, replacement] of KEEP_PREFIX) out = out.replace(pattern, replacement);

  for (const pattern of PATTERNS) out = out.replace(pattern, REDACTED);

  return out;
}

export function redact(text: string, env: NodeJS.ProcessEnv = process.env): string {
  return redactWith(text, secretValues(env));
}

/** The start of a PEM private key block, and its end, as the private key pattern above matches them. */
const KEY_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const KEY_END = /-----END [A-Z ]*PRIVATE KEY-----/;

/**
 * Text that was cut short at its end (output kept only up to a limit), made safe to redact: the patterns above match
 * whole secrets only, so a secret cut in the middle would survive in part. The word at the cut is dropped (a token or
 * a value may run on past it), so is the end of any secret environment value it ends with (a value may hold spaces),
 * and a private key block whose end was cut off is replaced from its start. Over-redacts rather than lets a part
 * through; the result is still to be redacted as a whole.
 */
export function redactCutEnd(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = withoutSecretStart(text.replace(/\S+$/, ''), secretValues(env));
  const begin = [...out.matchAll(new RegExp(KEY_BEGIN.source, 'g'))].at(-1);

  if (begin?.index !== undefined && !KEY_END.test(out.slice(begin.index)))
    out = `${out.slice(0, begin.index)}${REDACTED}`;

  return out;
}

/**
 * Words a tail cut after or inside a key may start with up to and with its value, in the patterns above: the rest of
 * a key cut mid-word, the separator (which may stand apart from the key), the scheme and the value itself
 * (`Author` | `ization : Bearer abcd…`, `Authorization` | `: Bearer abcd…`, `password` | `: hunter22`,
 * `Bearer` | ` abcd…`).
 */
const KEYED_VALUE_WORDS = 4;

/**
 * Text that was cut short at its start (the last part of output kept), made safe to redact as `redactCutEnd` does at
 * the other end. A pattern that needs its key (`password: …`, `Authorization: Bearer …`) does not match a value whose
 * key was cut off, so the first words are dropped, as many as may follow a key up to its value, whether or not the
 * cut fell between words; so is the start of any secret environment value it then starts with. The body of a private
 * key block whose start was cut off is replaced through its end, or, when its end did not come either, as far as its
 * lines go (see `keyBodyLength`).
 */
export function redactCutStart(text: string, env: NodeJS.ProcessEnv = process.env): string {
  const secrets = secretValues(env);
  // A cut inside a secret environment value leaves the text starting with the rest of it: dropped first, before a
  // marker put at the start could hide it.
  const rest = withoutSecretEnd(text, secrets);
  const end = KEY_END.exec(rest);
  const body = keyBodyLength(rest);
  const out =
    end !== null && !KEY_BEGIN.test(rest.slice(0, end.index))
      ? `${REDACTED}${rest.slice(end.index + end[0].length)}`
      : body > 0
        ? `${REDACTED}${rest.slice(body)}`
        : rest.replace(new RegExp(`^\\s*\\S+(?:\\s+\\S+){0,${KEYED_VALUE_WORDS - 1}}`), '');

  // And again after the words are dropped, for a value whose end they ran into.
  return withoutSecretEnd(out, secrets);
}

/**
 * Output cut at its start or at its end without what may be left there of a secret environment value the cut fell
 * inside: the longest start of any value the text ends with (`'end'`), or the longest end of any value it starts with
 * (`'start'`), a whole value included. Only one value can cross the cut, and the longest overlap takes all that is
 * left of it, with any value or keyed secret inside it. Done on the text as it came, before anything is replaced:
 * redacting a value or a `password=…` inside it would change what is left of it, so it would no longer be found.
 * Over-removes rather than leaves a part.
 */
export function withoutCutSecretValue(
  text: string,
  cut: 'start' | 'end',
  env: NodeJS.ProcessEnv = process.env,
): string {
  const secrets = secretValues(env);
  let longest = 0;

  for (const value of secrets)
    for (let length = Math.min(value.length, text.length); length > longest; length--)
      if (cut === 'end' ? text.endsWith(value.slice(0, length)) : text.startsWith(value.slice(-length))) {
        longest = length;
        break;
      }

  if (longest === 0) return text;
  // What is removed reaches over every whole value it would cut into (`API_TOKEN` ending where `DB_SECRET`'s start
  // crosses the cut), and on over any that reaches into in turn: a value cut in part is no longer found whole.
  return cut === 'end'
    ? text.slice(0, widenedStart(text, secrets, text.length - longest))
    : text.slice(widenedEnd(text, secrets, longest));
}

/**
 * Where a span that ends the text starts once widened over every occurrence of a secret crossing its start, and on
 * over any crossing the start that one gives (the transitive closure). Only the text around the start is searched: an
 * occurrence of a value V crossing it starts less than |V| before it, so memory stays O(max |V|) whatever the length
 * of the text. Each step moves the start left by at least one character (by |V| - 1 over a run of one repeated
 * value), so time is O(n * values * |V|) at worst and linear in practice.
 */
function widenedStart(text: string, secrets: string[], from: number): number {
  let start = from;

  for (;;) {
    let next = start;

    for (const value of secrets) {
      // The first occurrence starting in (start - |V|, start) reaches furthest left.
      const low = Math.max(0, start - value.length + 1);
      const at = text.slice(low, start + value.length - 1).indexOf(value);

      if (at >= 0 && low + at < next) next = low + at;
    }

    if (next === start) return start;
    start = next;
  }
}

/** Where a span that starts the text ends once widened as `widenedStart` widens one at the other end. */
function widenedEnd(text: string, secrets: string[], from: number): number {
  let end = from;

  for (;;) {
    let next = end;

    for (const value of secrets) {
      // The last occurrence starting in (end - |V|, end) reaches furthest right.
      const low = Math.max(0, end - value.length + 1);
      const at = text.slice(low, end + value.length - 1).lastIndexOf(value);

      if (at >= 0 && low + at + value.length > next) next = low + at + value.length;
    }

    if (next === end) return end;
    end = next;
  }
}

/** Text without the start of any of `secrets` it ends with (a value cut after the text). */
function withoutSecretStart(text: string, secrets: string[]): string {
  let out = text;

  for (const value of secrets)
    for (let length = Math.min(value.length - 1, out.length); length > 0; length--)
      if (out.endsWith(value.slice(0, length))) {
        out = out.slice(0, out.length - length);
        break;
      }

  return out;
}

/** Text without the end of any of `secrets` it starts with (the rest of a value cut before the text). */
function withoutSecretEnd(text: string, secrets: string[]): string {
  let out = text;

  for (const value of secrets)
    for (let length = Math.min(value.length - 1, out.length); length > 0; length--)
      if (out.startsWith(value.slice(-length))) {
        out = out.slice(length);
        break;
      }

  return out;
}

/**
 * A line of a PEM block between its BEGIN and END lines: base64, one of its headers (`Proc-Type: 4,ENCRYPTED`,
 * `DEK-Info: …`) or blank, indented or not (a key in a YAML `key: |` block). Base64 may hold markers: a secret
 * environment value inside a body line is already redacted when the line is read here (`[REDACTED]RRRR…`).
 */
const KEY_BODY_LINE = /^\s*(?:(?:[A-Za-z0-9+/=]|\[REDACTED\])*|(?:Proc-Type|DEK-Info): .*)\r?$/;
/** A base64 line, markers allowed, as `KEY_BODY_LINE` takes one. */
const KEY_BASE64_TEXT = /^\s*((?:[A-Za-z0-9+/=]|\[REDACTED\])+)\r?$/;

/** Whether a line is base64 long enough (16 characters or more) to be part of a key body rather than a word. */
function keyBase64Line(line: string): boolean {
  const base64 = KEY_BASE64_TEXT.exec(line)?.[1];

  if (base64 === undefined) return false;
  const markers = base64.split(REDACTED).length - 1;

  // A marker counts for the fewest characters the value it stands for had, so the line counts whenever the line as it
  // came would have.
  return base64.length - markers * (REDACTED.length - SECRET_VALUE_MIN_LENGTH) >= 16;
}

/**
 * The length, in characters, of the start of text cut inside a private key block that is the rest of its body: the
 * line the cut fell in, and the lines after it that a PEM block's body may hold, when the first of them, or any after
 * it, is base64 of a key's line length. 0 when the text does not start so; then it is redacted as any other cut text.
 */
function keyBodyLength(text: string): number {
  const lines = text.split('\n');
  let count = 1;

  while (count < lines.length && KEY_BODY_LINE.test(lines[count] as string)) count++;
  const run = lines.slice(0, count);

  if (!run.some(keyBase64Line)) return 0;

  return run.join('\n').length;
}

/**
 * `redact` with the secret environment values collected once, for code that redacts many strings in one go
 * (reading environment variables on every call is the slow part).
 */
export function createRedactor(env: NodeJS.ProcessEnv = process.env): (text: string) => string {
  const secrets = secretValues(env);

  return (text) => redactWith(text, secrets);
}

/** Redact every string inside a JSON-like value. Secret environment values are collected once per call. */
export function redactDeep<T>(value: T, env: NodeJS.ProcessEnv = process.env): T {
  const secrets = secretValues(env);
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return redactWith(v, secrets);

    if (Array.isArray(v)) return v.map(walk);

    if (v !== null && typeof v === 'object') {
      const out: Record<string, unknown> = {};

      for (const [k, inner] of Object.entries(v)) out[k] = walk(inner);

      return out;
    }

    return v;
  };

  return walk(value) as T;
}
