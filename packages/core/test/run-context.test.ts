import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  callInSandbox,
  type LogEvent,
  logEvent,
  nodeMemoryFlags,
  outOfMemory,
  redactCutEnd,
  redactCutStart,
  runCommand,
  runProjectTests,
  STDERR_TAIL_CHARS,
  traceCollector,
  withoutCutSecretValue,
  withRunContext,
} from '../src/index.js';

const tmp = () => realpathSync(mkdtempSync(path.join(tmpdir(), 'veritas-ctx-')));

describe('run context', () => {
  it('sends redacted events to every sink of the current and enclosing contexts, and nowhere outside', async () => {
    const outer: LogEvent[] = [];
    const inner: LogEvent[] = [];
    logEvent('info', 'nobody listens');
    await withRunContext({ sinks: [(e) => outer.push(e)] }, () =>
      withRunContext({ sinks: [(e) => inner.push(e)] }, async () => {
        logEvent('debug', 'token ghp_abcdefghijklmnopqrstuvwxyz', {
          header: 'Bearer sk-ant-abcdefghijklmnopqrst',
        });
      }),
    );
    expect(inner).toHaveLength(1);
    expect(outer).toEqual(inner);
    expect(JSON.stringify(inner)).not.toMatch(/ghp_|sk-ant-/);
    expect(inner[0]).toMatchObject({ level: 'debug' });
  });

  it('records each child process with its outcome and a cwd relative to the root', async () => {
    const root = tmp();
    const events: LogEvent[] = [];
    await withRunContext({ root, sinks: [(e) => events.push(e)] }, () =>
      runCommand(process.execPath, ['-e', 'process.exit(3)'], { cwd: root, timeoutMs: 20_000 }),
    );
    expect(events).toEqual([
      expect.objectContaining({ event: 'process-start', cwd: '.', level: 'debug' }),
      expect.objectContaining({ event: 'process', cwd: '.', exitCode: 3, timedOut: false, level: 'debug' }),
    ]);
  });

  it('sends output lines as events only when asked, without terminal escapes', async () => {
    const root = tmp();
    const script = "process.stdout.write('one\\n\\u001b[32mtwo\\u001b[0m\\n'); process.stderr.write('three')";
    const run = async (logOutput: boolean) => {
      const events: LogEvent[] = [];
      await withRunContext({ root, sinks: [(e) => events.push(e)] }, () =>
        runCommand(process.execPath, ['-e', script], { cwd: root, timeoutMs: 20_000, logOutput }),
      );

      return events.filter((e) => e.event === 'process-output').map((e) => [e.stream, e.message]);
    };
    expect(await run(false)).toEqual([]);
    expect(await run(true)).toEqual([
      ['stdout', expect.stringMatching(/: one$/)],
      ['stdout', expect.stringMatching(/: two$/)],
      ['stderr', expect.stringMatching(/: three$/)],
    ]);
  });

  it('never sends a private key spread over lines, even split between chunks, and cuts long lines', async () => {
    const root = tmp();
    const script = [
      'const w = (t) => process.stdout.write(t);',
      "w('before\\n-----BEGIN PRIV');",
      'setTimeout(() => {',
      "  w('ATE KEY-----\\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\\n-----END PRIVATE KEY-----\\nafter\\n');",
      "  w('x'.repeat(100000));",
      "  w('y'.repeat(100000) + '\\nlast');",
      '}, 100);',
    ].join('\n');
    const events: LogEvent[] = [];
    await withRunContext({ root, sinks: [(e) => events.push(e)] }, () =>
      runCommand(process.execPath, ['-e', script], { cwd: root, timeoutMs: 20_000, logOutput: true }),
    );
    const messages = events
      .filter((e) => e.event === 'process-output')
      .map((e) => e.message.replace(/^\S+: /, ''));
    // The long line is one word that runs past the cut, so none of it is shown.
    expect(messages).toEqual(['before', '[REDACTED]', 'after', '...', 'last']);
  });

  /** The process-output messages of a Node.js script run with logOutput, without the `node: ` prefix. */
  const outputOf = async (script: string, env?: Record<string, string>) => {
    const root = tmp();
    const events: LogEvent[] = [];
    await withRunContext({ root, sinks: [(e) => events.push(e)] }, () =>
      runCommand(process.execPath, ['-e', script], {
        cwd: root,
        timeoutMs: 20_000,
        logOutput: true,
        ...(env ? { env } : {}),
      }),
    );

    return events.filter((e) => e.event === 'process-output').map((e) => e.message.replace(/^\S+: /, ''));
  };

  it('never shows part of a secret that crosses the cut of a long line', async () => {
    const ghp = `ghp_${'A'.repeat(36)}`;
    const sk = `sk-${'b'.repeat(40)}`;
    const name = 'VERITAS_TEST_CUT_TOKEN';
    const secret = 'Zq9vWm2xRt7yPk4sLc8n';
    const lines = [
      `${'f '.repeat(145)}${ghp} tail`,
      `${'g'.repeat(290)} ${sk} tail`,
      `${'h '.repeat(146)}${secret}x`,
    ];
    process.env[name] = secret;

    try {
      const messages = await outputOf(
        `process.stdout.write(${JSON.stringify(lines.join('\n'))} + '\\n' + process.env.SHOWN)`,
        { SHOWN: `${'i '.repeat(147)}${secret} end` },
      );
      expect(messages).toHaveLength(4);

      for (const message of messages) {
        expect(message.length).toBeLessThanOrEqual(303);
        expect(message).not.toMatch(/ghp_A|sk-b|Zq9v/);
      }
      expect(messages[0]).toBe(`${'f '.repeat(145).trimEnd()} [REDACTED]...`);
      expect(messages[1]).toBe(`${'g'.repeat(290)}...`);
      expect(messages[2]).toBe(`${'h '.repeat(146).trimEnd()}...`);
    } finally {
      delete process.env[name];
    }
  });

  it('redacts a secret whose value is on the line after its key', async () => {
    const token = 'abcDEF0123456789ghiJKL';
    const messages = await outputOf(
      `process.stdout.write('password:\\n  hunter2secretvalue\\nAuthorization: Bearer\\n${token}\\nplain\\n')`,
    );
    expect(messages).toEqual(['password:', '[REDACTED]', 'Authorization: Bearer', '[REDACTED]', 'plain']);
  });

  it('removes every terminal escape and control character, keeps the last redraw of a line and whole characters', async () => {
    const script = [
      'const w = (t) => process.stdout.write(t);',
      "w('a\\u001b]52;c;c2VjcmV0\\u0007b\\u001b]0;title\\u001b\\\\c\\u001b[>cd\\u0007e\\u001b[1;2Hf\\u001b(Bg\\n');",
      "w('10%\\r20%\\r30%\\r\\n');",
      "w('crlf\\r');",
      'setTimeout(() => {',
      "  w('\\nhalf');",
      "  const bytes = Buffer.from('é字');",
      '  w(bytes.subarray(0, 1));',
      '  setTimeout(() => { w(bytes.subarray(1, 4)); setTimeout(() => w(bytes.subarray(4)), 50); }, 50);',
      '}, 50);',
    ].join('\n');
    expect(await outputOf(script)).toEqual(['abcdefg', '30%', 'crlf', 'halfé字']);
  });

  it('never writes a trace larger than its cap in UTF-8 bytes, truncation line included', () => {
    const trace = traceCollector(1000);

    for (let i = 0; i < 50; i++)
      trace.sink({ time: 't', level: 'debug', message: `事象 ${i} ${'あ'.repeat(30)}` });
    const text = trace.text();
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(1000);
    expect(text).toMatch(/later event\(s\) were dropped/);
  });

  it('stays within even a tiny cap', () => {
    for (const cap of [100, 200]) {
      const trace = traceCollector(cap);

      for (let i = 0; i < 10; i++) trace.sink({ time: 't', level: 'debug', message: `event ${i}` });
      expect(Buffer.byteLength(trace.text(), 'utf8')).toBeLessThanOrEqual(cap);
    }
  });

  it('keeps a bounded trace and says how many events it dropped', () => {
    const trace = traceCollector(400);

    for (let i = 0; i < 20; i++) trace.sink({ time: 't', level: 'debug', message: `event ${i}` });
    const lines = trace.text().trim().split('\n');
    expect(lines.length).toBeLessThan(20);
    expect(JSON.parse(lines.at(-1) as string).message).toMatch(
      /trace truncated at 400 bytes; \d+ later event/,
    );
  });
});

describe('memory limits', () => {
  it('gives project test runs the memory limit through NODE_OPTIONS, and nothing else from the user', async () => {
    const root = tmp();
    const run = (memoryMb?: number) =>
      runProjectTests(process.execPath, ['-e', 'process.stdout.write(process.env.NODE_OPTIONS ?? "none")'], {
        cwd: root,
        timeoutMs: 20_000,
        ...(memoryMb ? { memoryMb } : {}),
      });
    // --disable-sigusr1 is never put there: an older Node.js the tests start would refuse to run.
    expect((await run(512)).stdout).toBe('--max-old-space-size=512');
    expect((await run()).stdout).toBe('none');
    expect(await withRunContext({ memoryMb: 768 }, () => run().then((r) => r.stdout))).toBe(
      '--max-old-space-size=768',
    );
    expect(nodeMemoryFlags(1024)).toEqual(['--max-old-space-size=1024']);
    expect(
      outOfMemory('FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory'),
    ).toBe(true);
  });

  it('keeps the inspector of project test runs closed to SIGUSR1 where Node.js allows it', async () => {
    if (process.platform === 'win32' || !process.allowedNodeEnvironmentFlags.has('--disable-sigusr1')) return;
    const run = await runProjectTests(
      process.execPath,
      [
        '-e',
        "process.kill(process.pid, 'SIGUSR1'); setTimeout(() => process.stdout.write(String(require('node:inspector').url())), 300)",
      ],
      { cwd: tmp(), timeoutMs: 20_000 },
    );
    expect(run.stdout).toBe('undefined');
    // A worker the runner forks (as Vitest's forks pool and Jest do) inherits the flag through execArgv.
    const root = tmp();
    writeFileSync(
      path.join(root, 'worker.cjs'),
      "process.kill(process.pid, 'SIGUSR1'); setTimeout(() => process.stdout.write(String(require('node:inspector').url())), 300)",
    );
    const forked = await runProjectTests(
      process.execPath,
      ['-e', "require('node:child_process').fork('worker.cjs')"],
      { cwd: root, timeoutMs: 20_000 },
    );
    expect(forked.stdout).toBe('undefined');
  });

  it('reports a sandboxed call that runs out of memory as an error, never a result', async () => {
    const root = tmp();
    const file = path.join(root, 'grow.ts');
    writeFileSync(
      file,
      'export function grow(n: number): number { const keep: number[][] = []; for (;;) keep.push(new Array(1_000_000).fill(n)); }\n',
    );
    const result = await callInSandbox({
      root,
      modulePath: file,
      exportName: 'grow',
      calls: [[{ t: 'number', v: '1' }]],
      timeoutMs: 60_000,
      memoryMb: 32,
      allowNetworkWithoutIsolation: true,
    });
    expect(result.status).toBe('error');
    expect(result.error).toMatch(/ran out of memory \(limit 32 MiB/);
  }, 90_000);
});

describe('stderr past maxOutputBytes', () => {
  it('keeps the head in stderr and the end in stderrTail', async () => {
    const script =
      "for (let i = 0; i < 2000; i++) console.error('line ' + i); console.error('time budget of 45s exhausted: 2 mutants not run');";
    const r = await runCommand(process.execPath, ['-e', script], {
      cwd: tmp(),
      timeoutMs: 20_000,
      maxOutputBytes: 1000,
    });
    expect(r.stderr.startsWith('line 0\n')).toBe(true);
    expect(r.stderr).not.toContain('time budget');
    expect(r.stderrTail).toMatch(/line 1999\ntime budget of 45s exhausted: 2 mutants not run\n$/);
  });

  it('sets no stderrTail when stderr fits', async () => {
    const r = await runCommand(process.execPath, ['-e', "console.error('short')"], {
      cwd: tmp(),
      timeoutMs: 20_000,
    });
    expect(r.stderrTail).toBeUndefined();
  });
});

describe('output past maxOutputBytes', () => {
  const run = (script: string) =>
    runCommand(process.execPath, ['-e', script], { cwd: tmp(), timeoutMs: 20_000, maxOutputBytes: 1000 });

  it('keeps no more than the limit of a chunk that crosses it', async () => {
    const r = await run("process.stdout.write('a '.repeat(2500))");

    expect(r.stdout).toBe('a '.repeat(500));
  });

  it('counts the limit in UTF-8 bytes and cuts between characters', async () => {
    const r = await run("process.stdout.write('ab' + 'あ '.repeat(500))");

    expect(Buffer.byteLength(r.stdout)).toBeLessThanOrEqual(1000);
    expect(r.stdout).toBe(`ab${'あ '.repeat(249)}`);
  });

  it('keeps the part of stderr past the limit in stderrTail', async () => {
    const r = await run("process.stderr.write('x '.repeat(750) + 'END')");

    expect(r.stderr).toBe('x '.repeat(500));
    // The word at the cut is dropped from the head, and the first four words from the tail.
    expect(r.stderrTail).toBe(` ${'x '.repeat(246)}END`);
  });

  it('leaves no part of a token cut at the limit', async () => {
    const token = `ghp_${'B'.repeat(36)}`;
    const r = await run(
      `process.stdout.write('a'.repeat(990) + ' ${token}'); process.stderr.write('a'.repeat(995) + ' ${token} end')`,
    );

    for (const text of [r.stdout, r.stderr, r.stderrTail ?? ''])
      for (const part of ['ghp', 'BBBB']) expect(text).not.toContain(part);
    expect(r.stderrTail).toBe('');
  });

  it('leaves no part of a private key block cut at the limit', async () => {
    const block =
      '-----BEGIN RSA PRIVATE KEY-----\\n' + 'M'.repeat(2000) + '\\n-----END RSA PRIVATE KEY-----\\n';
    const r = await run(
      `process.stdout.write('x '.repeat(10) + '${block}'); process.stderr.write('x '.repeat(10) + '${block}after')`,
    );

    for (const text of [r.stdout, r.stderr, r.stderrTail ?? '']) expect(text).not.toContain('MMMM');
    expect(r.stdout).toContain('[REDACTED]');
    expect(r.stderrTail).toBe('[REDACTED]\nafter');
  });

  it('keeps the head the start of the output once a character did not fit', async () => {
    const r = await run(
      "const out = process.stdout, err = process.stderr, head = 'a'.repeat(997) + ' b';" +
        'out.write(head); err.write(head);' +
        "setTimeout(() => { out.write('あ'); err.write('あ x y z'); setTimeout(() => { out.write('Z'); err.write(' Z'); }, 50); }, 50);",
    );

    expect(r.stdout).toBe(`${'a'.repeat(997)} `);
    expect(r.stderr).toBe(`${'a'.repeat(997)} `);
    expect(r.stderrTail).toBe(' Z');
  });

  it('drops the part of a secret environment value at either cut, spaces and all', () => {
    const env = { API_TOKEN: 'hunter2 secret value is very long here' };

    expect(redactCutEnd('before hunter2 secret valu', env)).toBe('before ');
    // The rest of the value goes, then the first four words of what follows.
    expect(redactCutStart('cret value is very long here after one two three four five', env)).toBe(
      ' four five',
    );
    expect(redactCutStart('alue is very long here w1 w2 w3 w4 kept', env)).toBe(' kept');
  });

  it('drops the rest of a multi-line secret environment value that a key body or an END line starts', () => {
    const cases: [string, string, string][] = [
      // A value with a base64 line, cut before it: the rest starts like a key body.
      [
        'key body',
        'prefix\nQUJDREVGR0hJSktMTU5PUA==\nsecret phrase with spaces',
        'fix\nQUJDREVGR0hJSktMTU5PUA==\n',
      ],
      // A value holding the end of a key block, cut inside the key.
      [
        'END line',
        'MIIBQUJDREVGR0hJSktM\n-----END RSA PRIVATE KEY-----\nsecret phrase with spaces',
        'IBQUJDREVGR0hJSktM\n-----END RSA PRIVATE KEY-----\n',
      ],
    ];

    for (const [label, value, start] of cases) {
      const tail = `${start}secret phrase with spaces\nlater output`;

      expect.soft(redactCutStart(tail, { API_TOKEN: value }), label).not.toContain('secret phrase');
    }
  });

  it('leaves no value at the tail whose key the cut left in the head', async () => {
    // Shorter than a bare `Bearer` value is taken for a token, so only its `Authorization` key makes it one.
    const token = 'abcd1234ef';
    // Each case puts its head at exactly the 1000 bytes kept, the rest past the cut.
    const cases: [string, string][] = [
      ['password:', ' hunter22 x y z'],
      ['password', ': hunter22 x y z'],
      ['Authorization: Bearer', ` ${token} x y z`],
      ['Authorization', `: Bearer ${token} x y z`],
      // Cut inside the key, with the separator apart from it.
      ['Author', `ization : Bearer ${token} x y z`],
    ];

    for (const [head, rest] of cases) {
      const before = `${'a'.repeat(999 - head.length)} ${head}`;
      const r = await run(`process.stderr.write(${JSON.stringify(before + rest)})`);

      expect.soft(r.stderr, head).toBe(before.replace(/\S+$/, ''));

      for (const secret of ['hunter22', token]) expect.soft(r.stderrTail ?? '', head).not.toContain(secret);
    }
  });

  it('leaves no value at the start of the kept tail whose key is cut off before it', async () => {
    // The tail keeps the last STDERR_TAIL_CHARS characters, which start right after `password:`.
    const r = await run(
      `process.stderr.write('a '.repeat(500)); process.stderr.write('password:' + ' hunter22 ' + 'z'.repeat(${STDERR_TAIL_CHARS} - 10))`,
    );

    expect(r.stderrTail).not.toContain('hunter22');
  });

  it('redacts a whole secret in the tail before dropping the words at its cut', async () => {
    const body = `${'M'.repeat(64)}\n`.repeat(5);
    const cases = [
      // Four words before the key, as many as the cut drops.
      ['x y z password: hunter22 trailing output', 'hunter22'],
      ['x y z Authorization: Bearer abcd1234ef trailing', 'abcd1234ef'],
      [`-----BEGIN RSA PRIVATE KEY-----\n${body}-----END RSA PRIVATE KEY-----\nafter`, 'MMMM'],
    ];

    for (const [rest, secret] of cases) {
      const r = await run(`process.stderr.write('a '.repeat(500) + ${JSON.stringify(rest)})`);

      expect.soft(r.stderr, rest).toBe('a '.repeat(500));
      expect.soft(r.stderrTail ?? '', rest).not.toContain(secret);
    }
  });

  it('redacts the rest of a private key body at the start of the tail when its end never came', async () => {
    const lines = `${'Q'.repeat(64)}\n`.repeat(6);
    const cases: [string, string, string][] = [
      // The head cut falls between the BEGIN line and the body.
      ['body', '', `${lines}`],
      // The head cut falls inside the BEGIN line, which the tail starts with the rest of.
      ['BEGIN line', '-----BEGIN', ` RSA PRIVATE KEY-----\n${lines}`],
      // An indented body (a key in a YAML `key: |` block), cut inside a line.
      ['indented body', '', `${'Q'.repeat(30)}\n${`    ${'Q'.repeat(64)}\n`.repeat(5)}`],
    ];

    for (const [label, head, rest] of cases) {
      const before = `${'a '.repeat(500 - Math.ceil(head.length / 2))}${head}`.slice(0, 1000);
      const r = await run(`process.stderr.write(${JSON.stringify(before + rest)})`);

      expect.soft(r.stderrTail ?? '', label).not.toContain('QQQQ');
    }
  });

  it('keeps an ordinary log line after a base64 line at the start of the tail', async () => {
    const r = await run(
      `process.stderr.write('a '.repeat(500) + ${JSON.stringify(`${'d0e1'.repeat(8)}\nError: something failed\n`)})`,
    );

    expect(r.stderrTail).toContain('Error: something failed');
  });

  it('keeps the later words of a tail that starts with ordinary words', async () => {
    const r = await run("process.stderr.write('a '.repeat(500) + 'one two three four five six seven')");

    expect(r.stderrTail).toBe(' five six seven');
  });

  it('drops what is left of a cut secret environment value before redacting the secrets inside it', async () => {
    const tailValue = 'x1 y1 password=aaaaaa1 m1 m2 m3 m4 m5 token=bbbbbb2 e1';
    const headValue = 'alpha1 beta2 password=aaaaaa1 gamma3 delta4';
    const previous = { tail: process.env.DB_SECRET, head: process.env.DB_PASSWORD };
    process.env.DB_SECRET = tailValue;
    process.env.DB_PASSWORD = headValue;

    try {
      // The head ends inside the value's first word; the tail starts with the rest of it.
      const tail = await run(
        `process.stderr.write(${JSON.stringify(`${'a '.repeat(498)}aa ${tailValue} later`)})`,
      );
      // The head ends before the value's last word.
      const head = await run(
        `process.stdout.write(${JSON.stringify(`${'a '.repeat(482)}${headValue} later`)})`,
      );

      for (const part of ['y1', 'm1', 'm3', 'm5', 'e1'])
        expect.soft(tail.stderrTail ?? '', part).not.toContain(part);
      for (const part of ['alpha1', 'beta2', 'gamma3']) expect.soft(head.stdout, part).not.toContain(part);
    } finally {
      for (const [name, value] of [
        ['DB_SECRET', previous.tail],
        ['DB_PASSWORD', previous.head],
      ] as const)
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
  });

  it('redacts a whole secret environment value at the cut whose start and end overlap', async () => {
    const value = 'a first second third fourth password=foobar fifth sixth a';
    const previous = process.env.API_TOKEN;
    process.env.API_TOKEN = value;

    try {
      // The head ends with the whole value; the tail starts with it.
      const head = await run(
        `process.stdout.write(${JSON.stringify(`bb ${'b '.repeat(470)}${value} later`)})`,
      );
      const tail = await run(`process.stderr.write(${JSON.stringify(`${'a '.repeat(500)}${value} later`)})`);

      for (const part of ['first', 'fourth', 'fifth', 'sixth']) {
        expect.soft(head.stdout, part).not.toContain(part);
        expect.soft(tail.stderrTail ?? '', part).not.toContain(part);
      }
    } finally {
      if (previous === undefined) delete process.env.API_TOKEN;
      else process.env.API_TOKEN = previous;
    }
  });

  it('drops all that is left of a cut secret environment value that holds another one', async () => {
    const inner = 'alpha-secret-1';
    const headValue = `w0 password=aaaaaa1 m1 m2 ${inner} tailword`;
    const tailValue = `zz1 ${inner} m3 m4 m5 m6 m7 password=bbbbbb2 q1`;
    const previous = {
      API_TOKEN: process.env.API_TOKEN,
      DB_SECRET: process.env.DB_SECRET,
      DB_PASSWORD: process.env.DB_PASSWORD,
    };
    process.env.API_TOKEN = inner;
    process.env.DB_SECRET = headValue;
    process.env.DB_PASSWORD = tailValue;

    try {
      // The head ends right after the inner value, inside the outer one.
      const headKept = `w0 password=aaaaaa1 m1 m2 ${inner}`;
      const head = await run(
        `process.stdout.write(${JSON.stringify(`${'b '.repeat((1000 - headKept.length) / 2)}${headValue} later`)})`,
      );
      // The tail starts with the inner value, inside the outer one.
      const tail = await run(
        `process.stderr.write(${JSON.stringify(`${'a '.repeat(498)}zz1 ${tailValue.slice(4)} later`)})`,
      );

      for (const part of ['w0', 'm1', 'm2', 'alpha']) expect.soft(head.stdout, part).not.toContain(part);
      for (const part of ['m6', 'm7', 'q1', 'alpha'])
        expect.soft(tail.stderrTail ?? '', part).not.toContain(part);
    } finally {
      for (const [name, value] of Object.entries(previous))
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
  });

  it('drops a whole secret environment value that the cut one reaches into, and on', async () => {
    const names = ['API_TOKEN', 'DB_SECRET', 'APP_CREDENTIAL'] as const;
    const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    const withEnv = async (env: Partial<Record<(typeof names)[number], string>>, script: string) => {
      for (const name of names) delete process.env[name];
      Object.assign(process.env, env);

      return run(script);
    };
    const write = (stream: 'stdout' | 'stderr', text: string) =>
      `process.${stream}.write(${JSON.stringify(text)})`;

    try {
      // The head ends inside DB_SECRET, whose start overlaps the end of the whole API_TOKEN before it.
      const head = await withEnv(
        {
          API_TOKEN: 'customer recovery phrase password=foobar suffix',
          DB_SECRET: 'suffix next remaining secret',
        },
        write(
          'stdout',
          `${'b '.repeat(474)}customer recovery phrase password=foobar suffix next remaining secret later`,
        ),
      );
      // The tail starts inside DB_SECRET, whose end overlaps the start of the whole API_TOKEN after it.
      const tail = await withEnv(
        { DB_SECRET: 'alpha beta crossing', API_TOKEN: 'crossing tail words w3 w4 w5 password=foobar zend' },
        write(
          'stderr',
          `${'a '.repeat(497)}alpha beta crossing tail words w3 w4 w5 password=foobar zend later`,
        ),
      );
      // API_TOKEN reaches into the head's cut DB_SECRET, and APP_CREDENTIAL into API_TOKEN.
      const chained = await withEnv(
        {
          APP_CREDENTIAL: 'start0 xx9 one1',
          API_TOKEN: 'one1 two2 password=foobar three3 bridge',
          DB_SECRET: 'bridge next remaining',
        },
        write(
          'stdout',
          `bb ${'b '.repeat(471)}start0 xx9 one1 two2 password=foobar three3 bridge next remaining later`,
        ),
      );

      for (const part of ['customer', 'recovery', 'phrase'])
        expect.soft(head.stdout, part).not.toContain(part);
      for (const part of ['w5', 'zend']) expect.soft(tail.stderrTail ?? '', part).not.toContain(part);
      for (const part of ['start0', 'xx9', 'two2', 'three3'])
        expect.soft(chained.stdout, part).not.toContain(part);
    } finally {
      for (const name of names)
        if (previous[name] === undefined) delete process.env[name];
        else process.env[name] = previous[name];
    }
  });

  it('widens what is removed at a cut over whole values transitively, whatever order the values come in', () => {
    // Listed so that one pass in this order meets APP_CREDENTIAL before API_TOKEN has moved the edge into it.
    const env = {
      APP_CREDENTIAL: 'start0 xx9 one1',
      API_TOKEN: 'one1 two2 password=foobar three3 bridge',
      DB_SECRET: 'bridge next remaining',
    };

    expect(
      withoutCutSecretValue('keep me start0 xx9 one1 two2 password=foobar three3 bridge next', 'end', env),
    ).toBe('keep me ');
    expect(
      withoutCutSecretValue('next bridge three3 password=foobar two2 one1 xx9 start0 keep', 'start', {
        APP_CREDENTIAL: 'one1 xx9 start0',
        API_TOKEN: 'bridge three3 password=foobar two2 one1',
        DB_SECRET: 'remaining next bridge',
      }),
    ).toBe(' keep');
  });

  it('widens what is removed at a cut in time linear in the overlapping values', () => {
    const started = performance.now();

    for (const cut of ['end', 'start'] as const)
      expect(withoutCutSecretValue('a'.repeat(1_000_000), cut, { API_TOKEN: 'aaaaaaaa' })).toBe('');
    // Linear work takes well under a tenth of this on a slow runner; the rescanning loop took seconds at 64k.
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('widens what is removed at a cut without a list of the occurrences, at the output cap', () => {
    // 10 MiB of `a` holds over ten million overlapping occurrences of the value; none of them is kept.
    const text = 'a'.repeat(10 * 1024 * 1024);
    const heap = process.memoryUsage().heapUsed;
    const started = performance.now();

    for (const cut of ['end', 'start'] as const)
      expect(withoutCutSecretValue(text, cut, { API_TOKEN: 'aaaaaaaa' })).toBe('');
    expect(performance.now() - started).toBeLessThan(5000);
    expect(process.memoryUsage().heapUsed - heap).toBeLessThan(64 * 1024 * 1024);
  });

  it('reads a key body line holding a redacted secret environment value as part of the body', async () => {
    const previous = process.env.API_TOKEN;
    process.env.API_TOKEN = 'ABCDEFGH';

    try {
      const body = `${'Q'.repeat(64)}\n${'ABCDEFGH'}${'R'.repeat(56)}\n${'S'.repeat(64)}\n`;
      const r = await run(`process.stderr.write(${JSON.stringify(`${'a '.repeat(500)}${body}`)})`);

      for (const part of ['QQQQ', 'RRRR', 'SSSS']) expect.soft(r.stderrTail ?? '', part).not.toContain(part);
    } finally {
      if (previous === undefined) delete process.env.API_TOKEN;
      else process.env.API_TOKEN = previous;
    }
  });
});
