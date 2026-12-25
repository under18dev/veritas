import { VeritasConfig } from '@under18dev/veritas-core';
import { jestTestRunner as jest } from '@under18dev/veritas-test-runner-jest';
import { nodeTestRunner as node } from '@under18dev/veritas-test-runner-node';
import { vitestTestRunner as vitest } from '@under18dev/veritas-test-runner-vitest';
import { describe, expect, it } from 'vitest';
import { inventoryTests } from '../src/index.js';
import { tempProject } from './helpers.js';

const SERVICE = `export const svc = { price: (n: number) => n + 1 };\nexport const value = (n: number) => n + 1;\nexport const two = 2;\n`;

const inventory = (root: string, recognition: Parameters<typeof inventoryTests>[0]['recognition']) =>
  inventoryTests({
    recognition,
    root,
    config: VeritasConfig.parse({ analysis: { testInclude: ['test/*.test.ts'] } }),
  });

function byName(tests: ReturnType<typeof inventory>['tests'], name: string) {
  const test = tests.find((candidate) => candidate.name === name);

  if (!test) throw new Error(`missing test: ${name}`);

  return test;
}

describe('test contexts and ordinary helpers', () => {
  const helperCases = (header: string, assertion: string) => `
    ${header}
    import { svc, two } from '../src/svc';
    function check(x: number) { ${assertion} }
    test('call result', () => { check(svc.price(1)); });
    test('imported value', () => { check(two); });
    test('let variable', () => {
      let n = svc.price(1);
      n += 0;
      check(n);
    });
  `;

  for (const [runner, recognition, header, assertion] of [
    ['Vitest', vitest.recognition, "import { expect, test } from 'vitest';", 'expect(x).toBe(2);'],
    ['Jest', jest.recognition, '', 'expect(x).toBe(2);'],
    [
      'node:test',
      node.recognition,
      "import { test } from 'node:test';\nimport assert from 'node:assert/strict';",
      'assert.equal(x, 2);',
    ],
  ] as const)
    it(`judges an ordinary assertion helper as before, never opaque (${runner})`, () => {
      const root = tempProject({
        'src/svc.ts': SERVICE,
        'test/helper.test.ts': helperCases(header, assertion),
      });
      const { tests } = inventory(root, recognition);

      for (const name of ['call result', 'imported value', 'let variable']) {
        expect(byName(tests, name).suspicions, `${runner} ${name}`).not.toContain('opaque_call');
        expect(byName(tests, name).suspicions, `${runner} ${name}`).not.toContain('no_assertion');
      }
    });

  it('judges a helper handed node:assert or an error, not a context, as asserting nothing', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/n28a.test.ts': `
        import { test } from 'node:test';
        import assert, { AssertionError } from 'node:assert';
        import { value } from '../src/svc';
        function helper(a) { a.equal(value(1), 2); }
        test('handed assert', () => { helper(assert); });
        test('handed an error', () => { helper(new AssertionError({ message: 'x' })); });
      `,
    });
    const { tests } = inventory(root, node.recognition);

    for (const name of ['handed assert', 'handed an error']) {
      expect(byName(tests, name).suspicions, name).toContain('no_assertion');
      expect(byName(tests, name).suspicions, name).not.toContain('opaque_call');
    }
  });

  it('keeps a test that hands its context to a helper using it in ways not followed inconclusive', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/c1.test.ts': `
        import { test } from 'node:test';
        import { value } from '../src/svc';
        const runner = { run(t) { t.assert.equal(value(1), 2); } };
        function destr({ assert }) { assert.equal(value(1), 2); }
        function viaMethod(t) { runner.run(t); }
        function stored(t) { const s = { t }; s.t.assert.equal(value(1), 2); }
        function args0() { arguments[0].assert.equal(value(1), 2); }
        function rest(...all) { all[0].assert.equal(value(1), 2); }
        test('destr caller', (t) => destr(t));
        test('viaMethod caller', (t) => viaMethod(t));
        test('stored caller', (t) => stored(t));
        test('args0 caller', (t) => args0(t));
        test('rest caller', (t) => rest(t));
        test('destr by reference', destr);
        test('viaMethod by reference', viaMethod);
        test('stored by reference', stored);
        test('args0 by reference', args0);
        test('rest by reference', rest);
      `,
    });
    const { tests } = inventory(root, node.recognition);

    // The destructured member is read as the context's: the assertion counts.
    expect(byName(tests, 'destr by reference').assertionCount).toBe(1);

    for (const name of ['destr caller', 'destr by reference']) {
      expect(byName(tests, name).suspicions, name).not.toContain('no_assertion');
      expect(
        byName(tests, name).targetCalls.some((call) => call.asserted),
        name,
      ).toBe(true);
    }

    for (const name of [
      'viaMethod caller',
      'stored caller',
      'args0 caller',
      'rest caller',
      'viaMethod by reference',
      'stored by reference',
      'args0 by reference',
      'rest by reference',
    ]) {
      expect(byName(tests, name).suspicions, name).not.toContain('no_assertion');
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    }
  });

  it("keeps Vitest's destructured expect working in a callback passed by name", () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/ctx.test.ts': `
        import { test } from 'vitest';
        import { value } from '../src/svc';
        function check({ expect }) { expect(value(1)).toBe(2); }
        test('by reference', check);
        test('inline', ({ expect }) => { expect(value(1)).toBe(2); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['by reference', 'inline']) {
      expect(byName(tests, name).suspicions, name).not.toContain('opaque_call');
      expect(byName(tests, name).suspicions, name).not.toContain('no_assertion');
    }
  });

  it('leaves a context handed through a variable assigned later inconclusive', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/mutable.test.ts': `
        import { test } from 'node:test';
        import { value } from '../src/svc';
        function check(t) { t.assert.equal(value(1), 2); }
        test('assigned later', (t) => {
          let context;
          context = t;
          check(context);
        });
        test('let never touching a context', () => {
          let n = value(1);
          n += 0;
          check(n);
        });
      `,
    });
    const { tests } = inventory(root, node.recognition);

    expect(byName(tests, 'assigned later').suspicions).not.toContain('no_assertion');
    expect(byName(tests, 'assigned later').suspicions).toContain('opaque_call');
    // An ordinary value: judged as before, not opaque.
    expect(byName(tests, 'let never touching a context').suspicions).not.toContain('opaque_call');
  });

  it('takes every write form for a reassignment, never tracing a variable written through a pattern', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/writes.test.ts': `
        import { test } from 'node:test';
        import { value } from '../src/svc';
        function check(t) { t.assert.equal(value(1), 2); }
        const fake = { assert: { equal() {} } };
        test('by reference', check);
        test('shorthand destructuring', (t) => {
          let context = t;
          ({ context } = { context: fake });
          check(context);
        });
        test('array destructuring', (t) => {
          let context = t;
          [context] = [fake];
          check(context);
        });
        test('nested destructuring', (t) => {
          let context = t;
          ({ a: [context] } = { a: [fake] });
          check(context);
        });
        test('for of', (t) => {
          let context = t;
          for (context of [fake]) void 0;
          check(context);
        });
      `,
    });
    const { tests } = inventory(root, node.recognition);

    for (const name of ['shorthand destructuring', 'array destructuring', 'nested destructuring', 'for of']) {
      // Never credited as the real context's assertion: inconclusive at most.
      expect(
        byName(tests, name).targetCalls.some((call) => call.asserted),
        name,
      ).toBe(false);
      expect(byName(tests, name).suspicions, name).not.toContain('no_assertion');
    }
  });

  it('reads the first parameter of a table-driven callback as a row, not a context', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/rows.test.ts': `
        import { describe, expect, test } from 'vitest';
        import { value } from '../src/svc';
        function checkRow(n: number) { expect(value(n)).toBe(2); }
        function checkFor([n]: [number], { expect: check }) { check(value(n)).toBe(2); }
        function suiteRows(n: number) { test('inside', () => expect(value(n)).toBe(2)); }
        test.each([[1]])('each %s', checkRow);
        test.for([[1]])('for %s', checkFor);
        describe.each([[1]])('suite %s', suiteRows);
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['each %s', 'for %s', 'inside'])
      expect(byName(tests, name).suspicions, name).not.toContain('opaque_call');
  });

  it('takes a test whose own context goes where it is not followed for inconclusive', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/escapes.test.ts': `
        import { test } from 'node:test';
        import { value } from '../src/svc';
        function second(n, t) { t.assert.equal(value(n), 2); }
        function first(t) { t.assert.equal(value(1), 2); }
        test('later argument', (t) => { second(1, t); });
        test('Reflect.apply', (t) => { Reflect.apply(first, null, [t]); });
        test('call with this', (t) => { first.call(t, t); });
        test('stored in an array', (t) => { const box = [t]; box[0].assert.equal(value(1), 2); });
        test('stored in an object', (t) => { const box = { t }; box.t.assert.equal(value(1), 2); });
        test('own assertion', (t) => { second(1, t); t.assert.equal(value(1), 2); });
      `,
    });
    const { tests } = inventory(root, node.recognition);

    for (const name of [
      'later argument',
      'Reflect.apply',
      'call with this',
      'stored in an array',
      'stored in an object',
    ]) {
      expect(byName(tests, name).suspicions, name).not.toContain('no_assertion');
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    }
    // It asserts on its own: nothing hidden to leave inconclusive.
    expect(byName(tests, 'own assertion').suspicions).not.toContain('opaque_call');
  });

  for (const [runner, recognition, header, assertion] of [
    ['Vitest', vitest.recognition, "import { expect, test } from 'vitest';", 'expect(o.price(1)).toBe(2);'],
    ['Jest', jest.recognition, '', 'expect(o.price(1)).toBe(2);'],
    [
      'node:test',
      node.recognition,
      "import { test } from 'node:test';\nimport assert from 'node:assert/strict';",
      'assert.equal(o.price(1), 2);',
    ],
  ] as const)
    it(`never takes a project object called through a helper parameter for no project call (${runner})`, () => {
      const root = tempProject({
        'src/svc.ts': SERVICE,
        'test/obj.test.ts': `
          ${header}
          import { svc } from '../src/svc';
          function checkObj(o) { ${assertion} }
          test('through a parameter', () => { checkObj(svc); });
        `,
      });
      const { tests } = inventory(root, recognition);
      const test = byName(tests, 'through a parameter');

      expect(test.suspicions, runner).not.toContain('target_not_called');
      expect(test.suspicions, runner).toContain('opaque_call');
    });

  it('links an assertion to a project call that runs the closure writing what it reads', () => {
    const root = tempProject({
      'src/compose.ts': `
        export const compose = (middleware: [(c: object, next: () => void) => void][]) => (c: object) => {
          for (const [run] of middleware) run(c, () => {});
          return c;
        };
        export class App {
          handlers: (() => void)[] = [];
          on(handler: () => void) { this.handlers.push(handler); }
        }
      `,
      'test/compose.test.ts': `
        import { describe, expect, it } from 'vitest';
        import { App, compose } from '../src/compose';
        const tuple = (fn: (c: object, next: () => void) => void): [typeof fn] => [fn];
        describe('Compose', () => {
          it('should compose w/ other compositions', () => {
            const called: number[] = [];
            compose([tuple((_c, next) => { called.push(1); next(); })])({});
            expect(called).toEqual([1]);
          });
          it('written by the test itself', () => {
            let called = false;
            compose([])({});
            called = true;
            expect(called).toBe(true);
          });
        });
        describe('stream', () => {
          const app = new App();
          let aborted = false;
          app.on(() => { aborted = true; });
          const request = async () => { await Promise.resolve(); };
          it('Should call onAbort', async () => {
            await request();
            expect(aborted).toBe(true);
          });
        });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['should compose w/ other compositions', 'Should call onAbort']) {
      const test = byName(tests, name);

      // Linked, or inconclusive: never disconnected from the project call that runs the closure.
      expect(test.suspicions, name).not.toContain('target_not_called');
      expect(
        test.suspicions.includes('opaque_call') || test.targetCalls.some((call) => call.asserted),
        name,
      ).toBe(true);
    }
    expect(byName(tests, 'Should call onAbort').suspicions).toContain('opaque_call');
    expect(byName(tests, 'written by the test itself').suspicions).not.toContain('opaque_call');
  });

  it('never judges a test whose context goes where it is not followed as asserting nothing (safety net)', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/net.test.ts': `
        import { test } from 'node:test';
        import { value } from '../src/svc';
        test('handed to an unknown function', (t) => { (globalThis as any).run(t); });
        test('destructured and handed on', ({ assert }) => { (globalThis as any).run(assert); });
        test('aliased and returned', (t) => { const c = t as unknown; return c; });
        test('cast and stored', (t) => { const box = { c: t as unknown }; void box; });
        test('spread', (t) => { const copy = { ...t }; void copy; });
        test('tautological with an escaping context', (t) => {
          (globalThis as any).run(t);
          t.assert.equal(1, 1);
        });
        test('direct member calls only', (t) => { t.diagnostic(String(value(1))); t.assert.equal(value(1), 2); });
        test('reads a member in a template', (t) => { void \`\${t.name}\`; });
      `,
    });
    const { tests } = inventory(root, node.recognition);

    for (const name of [
      'handed to an unknown function',
      'destructured and handed on',
      'aliased and returned',
      'cast and stored',
      'spread',
      'tautological with an escaping context',
    ]) {
      const test = byName(tests, name);

      expect(test.suspicions, name).not.toContain('no_assertion');
      expect(test.suspicions, name).not.toContain('tautological_assertion');
      expect(test.suspicions, name).toContain('opaque_call');
    }
    expect(byName(tests, 'direct member calls only').suspicions).not.toContain('opaque_call');
    // Nothing escapes and nothing asserts: judged as before.
    expect(byName(tests, 'reads a member in a template').suspicions).toContain('no_assertion');
  });

  it("never reads Jest's done as a context", () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/done.test.ts': `
        import { value } from '../src/svc';
        function finish(done: () => void) { done(); }
        test('hands done on', (done) => { value(1); finish(done); });
        test('by reference', finish);
      `,
    });
    const { tests } = inventory(root, jest.recognition);

    for (const name of ['hands done on', 'by reference']) {
      expect(byName(tests, name).suspicions, name).not.toContain('opaque_call');
      expect(byName(tests, name).suspicions, name).toContain('no_assertion');
    }
  });

  it('follows a destructured member of the context handed to a helper', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/member.test.ts': `
        import { test } from 'node:test';
        import { value } from '../src/svc';
        function check(assert) { assert.equal(value(1), 2); }
        test('destructured member', ({ assert }) => { check(assert); });
      `,
    });
    const { tests } = inventory(root, node.recognition);

    expect(byName(tests, 'destructured member').suspicions).not.toContain('no_assertion');
    expect(byName(tests, 'destructured member').suspicions).toContain('opaque_call');
  });

  it("reads Vitest's test.for context at its position: ctx.expect, a renamed expect and a named helper", () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/for.test.ts': `
        import { test } from 'vitest';
        import { value } from '../src/svc';
        function check(ctx) { ctx.expect(value(1)).toBe(2); }
        function forHelper([n]: [number], ctx) { ctx.expect(value(n)).toBe(2); }
        test.for([[1]])('ctx.expect %s', ([n], ctx) => { ctx.expect(value(n)).toBe(2); });
        test.for([[1]])('renamed %s', ([n], { expect: e }) => { e(value(n)).toBe(2); });
        test.for([[1]])('named %s', forHelper);
        test.for([[1]])('handed on %s', ([n], ctx) => { void n; check(ctx); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['ctx.expect %s', 'renamed %s', 'named %s']) {
      expect(byName(tests, name).suspicions, name).not.toContain('no_assertion');
      expect(
        byName(tests, name).targetCalls.some((call) => call.asserted),
        name,
      ).toBe(true);
    }
    expect(byName(tests, 'handed on %s').suspicions).not.toContain('no_assertion');
  });

  it('counts only side-effect writers that can run for the test', () => {
    const root = tempProject({
      'src/app.ts': `
        export class App {
          handlers: (() => void)[] = [];
          on(handler: () => void) { this.handlers.push(handler); }
        }
      `,
      'test/scope.test.ts': `
        import { beforeEach, describe, expect, it } from 'vitest';
        import { App } from '../src/app';
        let flag = false;
        describe('other suite', () => {
          beforeEach(() => { new App().on(() => { flag = true; }); });
          it('writes in its own hook', () => { expect(flag).toBe(true); });
        });
        describe('suite', () => {
          it('another test writes', () => { new App().on(() => { flag = true; }); });
          it.skip('a skipped test writes', () => { new App().on(() => { flag = true; }); });
          it('only reads', () => { expect(flag).toBe(true); });
        });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    // Its own suite's hook writes: linked, inconclusive.
    expect(byName(tests, 'writes in its own hook').suspicions).toContain('opaque_call');
    // Only other tests and another suite's hook write: not linked.
    expect(byName(tests, 'only reads').suspicions).not.toContain('opaque_call');
  });

  it('takes a write through a cast for a reassignment', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/cast.test.ts': `
        import { test } from 'node:test';
        import { value } from '../src/svc';
        function check(t) { t.assert.equal(value(1), 2); }
        const fake = { assert: { equal() {} } };
        test('by reference', check);
        test('cast write', (t) => {
          let context = t;
          (context as any) = fake;
          check(context);
        });
        test('non-null write', (t) => {
          let context: typeof t | undefined = t;
          context! = fake as never;
          check(context);
        });
      `,
    });
    const { tests } = inventory(root, node.recognition);

    for (const name of ['cast write', 'non-null write']) {
      expect(
        byName(tests, name).targetCalls.some((call) => call.asserted),
        name,
      ).toBe(false);
      expect(byName(tests, name).suspicions, name).not.toContain('no_assertion');
    }
  });

  it('reads a context destructured with a const in the test body, and ends', { timeout: 20_000 }, () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/node.test.ts': `
        import { test } from 'node:test';
        import { value } from '../src/svc';
        test('const assert', (t) => {
          const { assert } = t;
          assert.equal(value(1), 2);
        });
        test('nested', (t) => {
          const { assert: { equal } } = t;
          equal(value(1), 2);
        });
        test('destructured then handed on', (t) => {
          const { assert } = t;
          (globalThis as any).run(assert);
        });
      `,
      'test/vitest.test.ts': `
        import { test } from 'vitest';
        import { value } from '../src/svc';
        test('const expect', (ctx) => {
          const { expect } = ctx;
          expect(value(1)).toBe(2);
        });
      `,
    });
    const nodeTests = inventory(root, node.recognition).tests;
    const vitestTests = inventory(root, vitest.recognition).tests;

    for (const name of ['const assert', 'nested']) {
      expect(byName(nodeTests, name).suspicions, name).not.toContain('opaque_call');
      expect(byName(nodeTests, name).suspicions, name).not.toContain('no_assertion');
    }
    expect(byName(nodeTests, 'destructured then handed on').suspicions).toContain('opaque_call');
    expect(byName(vitestTests, 'const expect').suspicions).not.toContain('opaque_call');
    expect(byName(vitestTests, 'const expect').suspicions).not.toContain('no_assertion');
  });

  it('reads what a fixpoint stopped at its cap decides as unknown, never hanging', {
    timeout: 20_000,
  }, () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/cap.test.ts': `
        import { test } from 'node:test';
        import { value } from '../src/svc';
        test('const assert', (t) => {
          const { assert } = t;
          value(1);
          assert.equal(1, 1);
        });
      `,
    });
    // Read in full: the alias is followed, and the assertion compares constants.
    expect(byName(inventory(root, node.recognition).tests, 'const assert').suspicions).toContain(
      'tautological_assertion',
    );
    const capped = inventoryTests({
      recognition: node.recognition,
      root,
      config: VeritasConfig.parse({ analysis: { testInclude: ['test/*.test.ts'] } }),
      iterationLimit: 0,
    });
    const test = byName(capped.tests, 'const assert');

    // Stopped at the cap: what the context leads to is unknown, never judged tautological or empty.
    expect(test.suspicions).toContain('opaque_call');
    expect(test.suspicions).not.toContain('tautological_assertion');
    expect(test.suspicions).not.toContain('no_assertion');
    // The limit holds for that call only.
    expect(byName(inventory(root, node.recognition).tests, 'const assert').suspicions).toContain(
      'tautological_assertion',
    );
  });

  it('leaves out skipped subtests, and scans todo ones and those whose options cannot be read', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/sub.test.ts': `
        import { test } from 'node:test';
        import { value } from '../src/svc';
        const options = (globalThis as any).options;
        test('skipped subtest', (t) => {
          value(1);
          t.test('child', { skip: true }, () => (globalThis as any).sink(t));
        });
        test('chained skip', (t) => {
          value(1);
          t.test.skip('child', () => (globalThis as any).sink(t));
        });
        test('todo subtest', (t) => {
          value(1);
          t.test.todo('child', () => (globalThis as any).sink(t));
        });
        test('options not read', (t) => {
          value(1);
          t.test('child', options, () => (globalThis as any).sink(t));
        });
      `,
    });
    const { tests } = inventory(root, node.recognition);

    for (const name of ['skipped subtest', 'chained skip']) {
      expect(byName(tests, name).suspicions, name).not.toContain('opaque_call');
      expect(byName(tests, name).suspicions, name).toContain('no_assertion');
    }

    // A todo subtest runs: what it does with the context counts.
    for (const name of ['todo subtest', 'options not read'])
      expect(byName(tests, name).suspicions, name).not.toContain('no_assertion');
  });

  it('takes what a todo subtest writes through project code as run, and what a skipped one writes as not', () => {
    const root = tempProject({
      'src/run.ts': 'export const run = (fn: () => void) => fn();\n',
      'test/todo.test.ts': `
        import { test } from 'node:test';
        import assert from 'node:assert/strict';
        import { run } from '../src/run';
        test('todo writer', async (t) => {
          let hit = 0;
          await t.test('w', { todo: true }, () => { run(() => { hit++; }); });
          assert.equal(hit, 1);
        });
        test('skipped writer', async (t) => {
          let hit = 0;
          await t.test('w', { skip: true }, () => { run(() => { hit++; }); });
          assert.equal(hit, 1);
        });
      `,
    });
    const { tests } = inventory(root, node.recognition);

    // The todo subtest's project call runs and writes what the test asserts: linked, never disconnected.
    expect(byName(tests, 'todo writer').suspicions).not.toContain('target_not_called');
    expect(
      byName(tests, 'todo writer').suspicions.includes('opaque_call') ||
        byName(tests, 'todo writer').targetCalls.some((call) => call.asserted),
    ).toBe(true);
    // The skipped one never runs.
    expect(byName(tests, 'skipped writer').suspicions).not.toContain('opaque_call');
  });

  it("applies the safety net to a running subtest's own context", () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/subctx.test.ts': `
        import { test } from 'node:test';
        import { value } from '../src/svc';
        function check(s) { s.assert.equal(value(1), 2); }
        const options = { timeout: 1000 };
        test('skip false', async (t) => {
          await t.test('child', { skip: false }, (s) => { Reflect.apply(check, null, [s]); });
        });
        test('const-held options', async (t) => {
          await t.test('child', options, (s) => { Reflect.apply(check, null, [s]); });
        });
        test('skipped child', async (t) => {
          value(1);
          await t.test('child', { skip: true }, (s) => { Reflect.apply(check, null, [s]); });
        });
      `,
    });
    const { tests } = inventory(root, node.recognition);

    for (const name of ['skip false', 'const-held options']) {
      expect(byName(tests, name).suspicions, name).not.toContain('no_assertion');
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    }
    expect(byName(tests, 'skipped child').suspicions).toContain('no_assertion');
  });

  it('takes a use past the alias depth assertion counting follows as unfollowed', () => {
    const aliases = Array.from({ length: 22 }, (_, index) => `const a${index + 1} = a${index};`).join('\n');
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/deep.test.ts': `
        import { test } from 'node:test';
        import { value } from '../src/svc';
        test('deep aliases', (a0) => {
          ${aliases}
          a22.assert.equal(value(1), 2);
        });
        test('shallow aliases', (a0) => {
          const a1 = a0;
          const a2 = a1;
          a2.assert.equal(value(1), 2);
        });
      `,
    });
    const { tests } = inventory(root, node.recognition);

    expect(byName(tests, 'deep aliases').suspicions).not.toContain('no_assertion');
    expect(byName(tests, 'shallow aliases').suspicions).not.toContain('no_assertion');
    expect(byName(tests, 'shallow aliases').suspicions).not.toContain('opaque_call');
  });

  for (const order of ['row first', 'normal first'] as const)
    it(`gives a function registered both with table rows and a context no credit from a row (${order})`, () => {
      const registrations =
        order === 'row first'
          ? "test.each([[{ equal() {} }]])('row %#', check);\ntest('normal', check);"
          : "test('normal', check);\ntest.each([[{ equal() {} }]])('row %#', check);";
      const root = tempProject({
        'src/svc.ts': SERVICE,
        'test/shared.test.ts': `
          import { test } from 'vitest';
          import { value } from '../src/svc';
          function check(e) { e.equal(value(1), 2); }
          ${registrations}
        `,
      });
      const { tests } = inventory(root, vitest.recognition);
      const row = byName(tests, 'row %#');
      const normal = byName(tests, 'normal');

      // A row's fake object never counts as an assertion.
      expect(row.assertionCount, order).toBe(0);
      expect(
        row.targetCalls.some((call) => call.asserted),
        order,
      ).toBe(false);
      // Which the parameter is here is not known: inconclusive, never credited from the row either.
      expect(normal.suspicions, order).toContain('opaque_call');
      expect(normal.suspicions, order).not.toContain('no_assertion');
    });

  it('takes a context named only in a type for no use of it', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/types.test.ts': `
        import { test } from 'node:test';
        import { value } from '../src/svc';
        test('typeof in an annotation', (t) => {
          const copy: typeof t | undefined = undefined;
          void copy;
          value(1);
        });
        test('satisfies a type of it', (t) => {
          const options = {} satisfies Partial<typeof t>;
          void options;
          value(1);
        });
      `,
    });
    const { tests } = inventory(root, node.recognition);

    for (const name of ['typeof in an annotation', 'satisfies a type of it']) {
      expect(byName(tests, name).suspicions, name).not.toContain('opaque_call');
      expect(byName(tests, name).suspicions, name).toContain('no_assertion');
    }
  });

  it('takes builtin methods of a project primitive or builtin for no project call, and project objects for one', () => {
    const root = tempProject({
      'src/svc.ts': `${SERVICE}export const names = ['a'];\nexport const when = new Date(0);\n`,
      'test/builtins.test.ts': `
        import { expect, test } from 'vitest';
        import { names, svc, two, when } from '../src/svc';
        function asText(n) { expect(n.toString()).toBe('2'); }
        function first(list) { expect(list.at(0)).toBe('a'); }
        function year(d) { expect(d.getUTCFullYear()).toBe(1970); }
        function price(o) { expect(o.price(1)).toBe(2); }
        test('primitive', () => { asText(two); });
        test('array', () => { first(names); });
        test('date', () => { year(when); });
        test('project object', () => { price(svc); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect(byName(tests, 'primitive').suspicions).not.toContain('opaque_call');

    // An object, builtin or not, may have its methods replaced (`names.at = …`): opaque.
    for (const name of ['array', 'date', 'project object'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
  });

  it('runs nothing under a skipped subtest at any depth, whatever todo marks sit around it', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/nesting.test.ts': `
        import { test } from 'node:test';
        import { value } from '../src/svc';
        test('skip inside todo', async (t) => {
          await t.test('todo', { todo: true }, async (s) => {
            await s.test('skip', { skip: true }, () => value(1));
          });
        });
        test('todo inside skip', async (t) => {
          await t.test('skip', { skip: true }, async (s) => {
            await s.test('todo', { todo: true }, () => value(1));
          });
        });
        test('todo alone', async (t) => {
          await t.test('todo', { todo: true }, () => value(1));
        });
      `,
    });
    const { tests } = inventory(root, node.recognition);

    for (const name of ['skip inside todo', 'todo inside skip'])
      expect(byName(tests, name).calledSymbols, name).toEqual([]);
    // A todo subtest alone runs: its call is recorded.
    expect(byName(tests, 'todo alone').calledSymbols).toEqual(['src/svc.ts#value']);
  });

  it('credits no assertion of a helper called in a todo subtest, nor in a skipped one inside it', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/helpers.test.ts': `
        import { test } from 'node:test';
        import assert from 'node:assert/strict';
        import { value } from '../src/svc';
        function check() { assert.equal(value(1), 2); }
        test('helper in todo', async (t) => {
          await t.test('child', { todo: true }, () => check());
        });
        test('helper in skip inside todo', async (t) => {
          await t.test('todo', { todo: true }, async (s) => {
            await s.test('skip', { skip: true }, () => check());
          });
        });
        test('helper in the test', () => { check(); });
      `,
    });
    const { tests } = inventory(root, node.recognition);

    for (const name of ['helper in todo', 'helper in skip inside todo']) {
      expect(byName(tests, name).suspicions, name).toContain('no_assertion');
      expect(
        byName(tests, name).targetCalls.some((call) => call.asserted),
        name,
      ).toBe(false);
    }
    expect(byName(tests, 'helper in the test').suspicions).not.toContain('no_assertion');
  });

  it('counts a teardown hook writer only once an earlier test of its scope ran', () => {
    const root = tempProject({
      'src/app.ts': 'export class App { on(handler: () => void) { handler(); } }\n',
      'test/teardown.test.ts': `
        import { afterEach, beforeEach, describe, expect, it } from 'vitest';
        import { App } from '../src/app';
        let set = false;
        let torn = false;
        describe('suite', () => {
          beforeEach(() => { new App().on(() => { set = true; }); });
          afterEach(() => { new App().on(() => { torn = true; }); });
          it('teardown first', () => { expect(torn).toBe(false); });
          it('setup writes', () => { expect(set).toBe(true); });
          it('teardown after a test', () => { expect(torn).toBe(true); });
        });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect(byName(tests, 'setup writes').suspicions).toContain('opaque_call');
    // `afterEach` runs before a test only after an earlier one.
    expect(byName(tests, 'teardown first').suspicions).not.toContain('opaque_call');
    expect(byName(tests, 'teardown after a test').suspicions).toContain('opaque_call');
  });

  it('reads arguments only within the function and the arrows that share it', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/arguments.test.ts': `
        import { test } from 'node:test';
        import { value } from '../src/svc';
        function nested(t) {
          function inner() { return arguments.length; }
          void inner;
          t.assert.equal(value(1), 2);
        }
        function viaArrow(t) {
          const read = () => arguments[0];
          void read;
          t.assert.equal(1, 1);
        }
        test('nested function', nested);
        test('arrow', viaArrow);
      `,
    });
    const { tests } = inventory(root, node.recognition);

    expect(byName(tests, 'nested function').suspicions).not.toContain('opaque_call');
    expect(byName(tests, 'nested function').targetCalls.some((call) => call.asserted)).toBe(true);
    // The arrow shares the function's arguments: what it reads is the context, not followed.
    expect(byName(tests, 'arrow').suspicions).toContain('opaque_call');
  });

  it('keeps a project subclass declared with a builtin type opaque', () => {
    const root = tempProject({
      'src/lazy.ts': `
        export class Lazy<T> extends Promise<T> {
          override then<A, B>(onFulfilled?: (value: T) => A | PromiseLike<A>, onRejected?: (reason: unknown) => B | PromiseLike<B>) {
            return super.then(onFulfilled, onRejected);
          }
        }
        export const lazy: Promise<number> = new Lazy<number>((resolve) => resolve(1));
        export const plain = Promise.resolve(1);
      `,
      'test/lazy.test.ts': `
        import { expect, test } from 'vitest';
        import { lazy, plain } from '../src/lazy';
        async function settle(p) { expect(await p.then((n) => n)).toBe(1); }
        test('project subclass', async () => { await settle(lazy); });
        test('Promise.resolve', async () => { await settle(plain); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect(byName(tests, 'project subclass').suspicions).toContain('opaque_call');
    expect(byName(tests, 'project subclass').suspicions).not.toContain('target_not_called');
    // A promise is an object too, whose `then` may be replaced: opaque.
    expect(byName(tests, 'Promise.resolve').suspicions).toContain('opaque_call');
  });

  it('reads no variable an assertion only names inside a function it never runs', () => {
    const root = tempProject({
      'src/app.ts': 'export class App { on(handler: () => void) { handler(); } }\n',
      'test/closure.test.ts': `
        import { expect, it } from 'vitest';
        import { App } from '../src/app';
        it('closure only', () => {
          let hit = 0;
          new App().on(() => { hit++; });
          expect(() => hit).toBeDefined();
        });
        it('read', () => {
          let hit = 0;
          new App().on(() => { hit++; });
          expect(hit).toBe(1);
        });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect(byName(tests, 'closure only').suspicions).not.toContain('opaque_call');
    expect(byName(tests, 'closure only').targetCalls.some((call) => call.asserted)).toBe(false);
    // Read: linked to the project call that runs the closure, or inconclusive.
    expect(
      byName(tests, 'read').suspicions.includes('opaque_call') ||
        byName(tests, 'read').targetCalls.some((call) => call.asserted),
    ).toBe(true);
  });

  it('takes any invocation of a project value through a helper parameter for a possible project call', () => {
    const root = tempProject({
      'src/svc.ts': `${SERVICE}export class Thing { value = 1; }\nexport const tag = (parts: TemplateStringsArray) => parts.join('');\n`,
      'test/invoke.test.ts': `
        import { expect, test } from 'vitest';
        import { Thing, tag } from '../src/svc';
        function make(Ctor) { expect(new Ctor().value).toBe(1); }
        function viaReflect(Ctor) { expect(Reflect.construct(Ctor, []).value).toBe(1); }
        function tagged(fn) { expect(fn\`x\`).toBe('x'); }
        function asserted(value) { expect(value).toBeDefined(); }
        test('new', () => { make(Thing); });
        test('Reflect.construct', () => { viaReflect(Thing); });
        test('tagged template', () => { tagged(tag); });
        test('only asserted on', () => { asserted(Thing); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['new', 'Reflect.construct', 'tagged template'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    // Handed only to an assertion, which reads it: no project call.
    expect(byName(tests, 'only asserted on').suspicions).not.toContain('opaque_call');
  });

  it("counts an earlier sibling suite's afterAll writer, and not its own suite's", () => {
    const root = tempProject({
      'src/app.ts': 'export class App { on(handler: () => void) { handler(); } }\n',
      'test/after-all.test.ts': `
        import { afterAll, describe, expect, it } from 'vitest';
        import { App } from '../src/app';
        let done = false;
        describe('first', () => {
          afterAll(() => { new App().on(() => { done = true; }); });
          it('inside', () => { expect(done).toBe(false); });
        });
        describe('second', () => {
          it('after the first suite', () => { expect(done).toBe(true); });
        });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect(byName(tests, 'inside').suspicions).not.toContain('opaque_call');
    expect(byName(tests, 'after the first suite').suspicions).toContain('opaque_call');
  });

  for (const [runner, recognition, header, runs, compares] of [
    [
      'Vitest',
      vitest.recognition,
      "import { expect, test } from 'vitest';",
      (f: string) => `expect(${f}).toThrow();`,
      (f: string) => `expect(${f}).toBeDefined();`,
    ],
    [
      'Jest',
      jest.recognition,
      '',
      (f: string) => `expect(${f}).toThrow();`,
      (f: string) => `expect(${f}).toBeDefined();`,
    ],
    [
      'node:test',
      node.recognition,
      "import { test } from 'node:test';\nimport assert from 'node:assert/strict';",
      (f: string) => `assert.throws(${f});`,
      (f: string) => `assert.ok(${f});`,
    ],
  ] as const)
    it(`takes an assertion that runs a project function for a call of it (${runner})`, () => {
      const root = tempProject({
        'src/explode.ts': "export function explode(): never { throw new Error('boom'); }\n",
        'test/runs.test.ts': `
          ${header}
          import { explode } from '../src/explode';
          function check(f) { ${runs('f')} }
          function look(f) { ${compares('f')} }
          test('helper runs it', () => { check(explode); });
          test('inline helper runs it', () => {
            const g = (f) => { ${runs('f')} };
            g(explode);
          });
          test('runs it directly', () => { ${runs('explode')} });
          test('helper compares it', () => { look(explode); });
          test('compares it directly', () => { ${compares('explode')} });
        `,
      });
      const { tests } = inventory(root, recognition);

      for (const name of ['helper runs it', 'inline helper runs it'])
        expect(byName(tests, name).suspicions, `${runner} ${name}`).toContain('opaque_call');
      // Run directly by the assertion: a call of it, asserted.
      const direct = byName(tests, 'runs it directly');
      expect(direct.calledSymbols, runner).toEqual(['src/explode.ts#explode']);
      expect(
        direct.targetCalls.some((call) => call.asserted),
        runner,
      ).toBe(true);
      // Only compared as a value: no call.
      expect(byName(tests, 'compares it directly').calledSymbols, runner).toEqual([]);
      expect(byName(tests, 'helper compares it').suspicions, runner).not.toContain('opaque_call');
    });

  it('takes a project object called through a helper parameter for unknown even when the helper calls project code', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/mixed.test.ts': `
        import { expect, test } from 'vitest';
        import { svc, value } from '../src/svc';
        function check(o) { value(1); expect(o.price(1)).toBe(2); }
        test('both', () => { check(svc); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect(byName(tests, 'both').suspicions).toContain('opaque_call');
  });

  it('counts no side-effect writer inside a function nothing references', () => {
    const root = tempProject({
      'src/app.ts': 'export class App { on(handler: () => void) { handler(); } }\n',
      'test/dead.test.ts': `
        import { expect, it } from 'vitest';
        import { App } from '../src/app';
        let dead = false;
        let live = false;
        function neverCalled() { new App().on(() => { dead = true; }); }
        function setUp() { new App().on(() => { live = true; }); }
        setUp();
        it('dead writer', () => { expect(dead).toBe(false); });
        it('live writer', () => { expect(live).toBe(true); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect(byName(tests, 'dead writer').suspicions).not.toContain('opaque_call');
    expect(byName(tests, 'live writer').suspicions).toContain('opaque_call');
  });

  it('credits only the callback an assertion runs, never its validator or a call receiver', () => {
    const root = tempProject({
      'src/check.ts': [
        'export function explode(): void { throw new Error("x"); }',
        'export function predicate(error: unknown): boolean { return error instanceof Error; }',
        'export function receiver(): void {}',
        '',
      ].join('\n'),
      'test/run.test.ts': `
        import { test } from 'node:test';
        import assert from 'node:assert/strict';
        import { explode, predicate, receiver } from '../src/check';
        test('validator only', () => { assert.doesNotThrow(() => {}, predicate); });
        test('throws with validator', () => { assert.throws(explode, predicate); });
        test('call receiver', () => { assert.throws.call(receiver, explode); });
        test('apply list', () => { assert.throws.apply(null, [explode, predicate]); });
      `,
    });
    const { tests } = inventory(root, node.recognition);

    expect(byName(tests, 'validator only').calledSymbols).toEqual([]);
    for (const name of ['throws with validator', 'call receiver', 'apply list']) {
      const found = byName(tests, name);
      expect(found.calledSymbols, name).toEqual(['src/check.ts#explode']);
      expect(
        found.targetCalls.some((call) => call.asserted),
        name,
      ).toBe(true);
    }
  });

  it('takes a project member handed to a helper that calls it for a project value', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'src/dflt.ts': 'export default function run(n: number) { return n + 1; }\n',
      'test/member.test.ts': `
        import { expect, test } from 'vitest';
        import * as project from '../src/svc';
        import * as mod from '../src/dflt';
        const local = { fn: (n: number) => n + 1 };
        function check(f) { expect(f(1)).toBe(2); }
        function look(o) { expect(o.price(1)).toBe(2); }
        test('namespace member', () => { look(project.svc); });
        test('element member', () => { look(project['svc']); });
        test('cast member', () => { check(project.value as (n: number) => number); });
        test('default member', () => { check(mod.default); });
        test('local member', () => { check(local.fn); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['namespace member', 'element member', 'cast member', 'default member'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    expect(byName(tests, 'local member').suspicions).not.toContain('opaque_call');
  });

  it('takes any helper use of a project value but a plain read for a possible call of it', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/uses.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        const arrow = (o) => o.price(1);
        function destructured({ price }) { expect(price(1)).toBe(2); }
        function check(o) { expect(o.price(1)).toBe(2); }
        function stores(o) { const box = [o]; expect(box.length).toBe(1); }
        function hands(o) { expect(String(o)).toBe('x'); }
        function reads(o) { expect(o).toBeDefined(); expect(typeof o).toBe('object'); }
        const service = svc;
        let literal = 3;
        const object = { n: 1 };
        test('expression body', () => { expect(arrow(svc)).toBe(2); });
        test('const alias', () => { check(service); });
        test('destructured parameter', () => { destructured(svc); });
        test('stored', () => { stores(svc); });
        test('handed to another call', () => { hands(svc); });
        test('plain reads', () => { reads(svc); });
        test('literal let', () => { check(literal); });
        test('local literal object', () => { check(object); });
        test('builtin instance', () => { check(new Map()); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of [
      'expression body',
      'const alias',
      'destructured parameter',
      'stored',
      'handed to another call',
    ])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    for (const name of ['plain reads', 'literal let', 'local literal object', 'builtin instance'])
      expect(byName(tests, name).suspicions, name).not.toContain('opaque_call');
  });

  it('leaves an assertion with a project validator inconclusive without crediting the validator', () => {
    const root = tempProject({
      'src/check.ts': [
        'export function explode(): void { throw new Error("x"); }',
        'export function predicate(error: unknown): boolean { return error instanceof Error; }',
        '',
      ].join('\n'),
      'test/validate.test.ts': `
        import { test } from 'node:test';
        import assert from 'node:assert/strict';
        import { predicate } from '../src/check';
        test('throws validated', () => { assert.throws(() => { throw new Error('x'); }, predicate); });
        test('rejects validated', async () => { await assert.rejects(async () => { throw new Error('x'); }, predicate); });
        test('regex validated', () => { assert.throws(() => { throw new Error('x'); }, /x/); });
        test('error class validated', () => { assert.throws(() => { throw new Error('x'); }, Error); });
      `,
    });
    const { tests } = inventory(root, node.recognition);

    for (const name of ['throws validated', 'rejects validated']) {
      const found = byName(tests, name);
      expect(found.suspicions, name).toContain('opaque_call');
      expect(found.calledSymbols, name).toEqual([]);
    }
    for (const name of ['regex validated', 'error class validated'])
      expect(byName(tests, name).suspicions, name).not.toContain('opaque_call');
  });

  it('credits a running assertion of a member named in brackets as the dot form', () => {
    const api = 'export const api = { explode(): void { throw new Error("x"); } };\n';
    const nodeRoot = tempProject({
      'src/api.ts': api,
      'test/bracket.test.ts': `
        import { test } from 'node:test';
        import assert from 'node:assert/strict';
        import { api } from '../src/api';
        test('assert bracket', () => { assert.throws(api['explode']); });
      `,
    });
    const vitestRoot = tempProject({
      'src/api.ts': api,
      'test/bracket.test.ts': `
        import { expect, test } from 'vitest';
        import { api } from '../src/api';
        test('expect bracket', () => { expect(api['explode']).toThrow(); });
      `,
    });

    for (const [name, found] of [
      ['assert bracket', byName(inventory(nodeRoot, node.recognition).tests, 'assert bracket')],
      ['expect bracket', byName(inventory(vitestRoot, vitest.recognition).tests, 'expect bracket')],
    ] as const) {
      expect(found.suspicions, name).not.toContain('target_not_called');
      expect(
        found.targetCalls.some((call) => call.asserted),
        name,
      ).toBe(true);
    }
  });

  it('follows what a local factory returns, and keeps primitive and package call results plain', () => {
    const root = tempProject({
      'src/svc.ts': `${SERVICE}export function make() { return { price: (n: number) => n + 1 }; }\n`,
      'test/factory.test.ts': `
        import { expect, test } from 'vitest';
        import { svc, make } from '../src/svc';
        function getService() { return svc; }
        const arrowService = () => svc;
        function getPlain() { return { n: 1 }; }
        function check(o) { expect(o.price(1)).toBe(2); }
        test('local factory', () => { check(getService()); });
        test('arrow factory', () => { check(arrowService()); });
        test('project factory', () => { check(make()); });
        test('plain factory', () => { check(getPlain()); });
        test('package result', () => { check(Object.create(null)); });
        test('primitive result', () => { check(svc.price(1)); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['local factory', 'arrow factory', 'project factory'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    for (const name of ['plain factory', 'package result', 'primitive result'])
      expect(byName(tests, name).suspicions, name).not.toContain('opaque_call');
  });

  it('maps arguments after a spread to every parameter they may land on', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/spread.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function check(a, b) { expect(a).toBe(1); expect(b.price(1)).toBe(2); }
        function first(a, b) { expect(a.price(1)).toBe(2); expect(b).toBe(1); }
        const none: number[] = [];
        const pair = [1] as const;
        test('unknown spread', () => { check(svc, ...none); });
        test('unknown spread before', () => { first(...none, svc); });
        test('known spread', () => { first(...pair, svc); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect(byName(tests, 'unknown spread before').suspicions).toContain('opaque_call');
    // \`pair\` holds one value: \`svc\` lands on \`b\`, which is only compared.
    expect(byName(tests, 'known spread').suspicions).not.toContain('opaque_call');
    // \`svc\` lands on \`a\`, which is only compared.
    expect(byName(tests, 'unknown spread').suspicions).not.toContain('opaque_call');
  });

  it('takes a parameter handed to a predicate matcher as run, and a data member read as plain', () => {
    const root = tempProject({
      'src/svc.ts': `${SERVICE}export const cfg = { limit: 3 };\nexport const lazy = { get limit() { return 3; } };\n`,
      'test/matchers.test.ts': `
        import { expect, test } from 'vitest';
        import { svc, value, lazy } from '../src/svc';
        const cfg = { limit: 3, svc };
        function satisfies(f) { expect(2).toSatisfy(f); }
        function compares(f) { expect(2).toBe(f); }
        function readCfg(c) { expect(c.limit).toBe(3); }
        function len(xs) { expect(xs.length).toBe(1); }
        test('predicate matcher', () => { satisfies(value); });
        test('compare matcher', () => { compares(value); });
        test('data member', () => { readCfg(cfg); });
        test('getter member', () => { readCfg(lazy); });
        test('array of call results', () => { len([svc.price(1)]); });
        test('array of project values', () => { len([svc]); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['predicate matcher', 'getter member'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    for (const name of ['compare matcher', 'data member', 'array of call results', 'array of project values'])
      expect(byName(tests, name).suspicions, name).not.toContain('opaque_call');
  });

  it('takes a builtin call result as project code when it is handed any', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/forward.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        const svcs = [svc];
        function check(o) { expect(o.price(1)).toBe(2); }
        function first(xs) { expect(xs[0].price(1)).toBe(2); }
        test('Object.assign', () => { check(Object.assign({}, svc)); });
        test('object spread', () => { check({ ...svc }); });
        test('Array.from', () => { first(Array.from(svcs)); });
        test('receiver map', () => { first([svc].map((each) => each)); });
        test('builtin of plain values', () => { check(Object.assign({}, { n: 1 })); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['Object.assign', 'object spread', 'Array.from', 'receiver map'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    expect(byName(tests, 'builtin of plain values').suspicions).not.toContain('opaque_call');
  });

  it('takes a coercing operator on an object parameter as a possible call, and a plain comparison as a read', () => {
    const root = tempProject({
      'src/svc.ts': `${SERVICE}export const cfg = { limit: 3 };\n`,
      'test/coerce.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        const cfg = { limit: 3, svc };
        function adds(o) { expect(o + 1).toBe(2); }
        function relates(o) { expect(o < 2).toBe(true); }
        function templates(o) { expect(\`\${o}\`).toBe('x'); }
        function negates(o) { expect(-o).toBe(-1); }
        function loose(o) { expect(o == 1).toBe(false); }
        function strict(o) { expect(o === svc).toBe(true); expect(o == null).toBe(false); expect(!o).toBe(false); }
        function instance(o) { expect(o instanceof Object).toBe(true); }
        function member(c) { expect(c.limit + 1).toBe(4); expect(\`\${c.limit}\`).toBe('3'); }
        test('addition', () => { adds(svc); });
        test('relation', () => { relates(svc); });
        test('template', () => { templates(svc); });
        test('negation', () => { negates(svc); });
        test('loose equality', () => { loose(svc); });
        test('strict comparisons', () => { strict(svc); });
        test('instanceof', () => { instance(svc); });
        test('primitive member', () => { member(cfg); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['addition', 'relation', 'template', 'negation', 'loose equality'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    for (const name of ['strict comparisons', 'instanceof', 'primitive member'])
      expect(byName(tests, name).suspicions, name).not.toContain('opaque_call');
  });

  it('ignores a context used only in a closure bound to a name never used', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/unused.test.ts': `
        import { test } from 'node:test';
        import { sink } from 'some-package';
        import { value } from '../src/svc';
        test('unused closure', (t) => { const unused = () => sink(t); value(1); });
        test('used closure', (t) => { const used = () => sink(t); used(); value(1); });
        test('referenced closure', (t) => { const kept = () => sink(t); const again = kept; value(1); });
        test('inline closure', (t) => { [1].forEach(() => sink(t)); value(1); });
      `,
    });
    const { tests } = inventory(root, node.recognition);
    const unused = byName(tests, 'unused closure');

    expect(unused.suspicions).toContain('no_assertion');
    expect(unused.suspicions).not.toContain('opaque_call');
    for (const name of ['used closure', 'referenced closure', 'inline closure']) {
      expect(byName(tests, name).suspicions, name).not.toContain('no_assertion');
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    }
  });

  it('takes a builtin instance as project code when its constructor is handed any', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/construct.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        const k = 'svc';
        function check(o) { expect(o.get('svc')).toBeDefined(); }
        test('map of project values', () => { check(new Map([[k, svc]])); });
        test('set of project values', () => { check(new Set([svc])); });
        test('promise of a project value', () => { check(new Promise((r) => r(svc))); });
        test('map of plain values', () => { check(new Map([['a', 1]])); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['map of project values', 'set of project values', 'promise of a project value'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    expect(byName(tests, 'map of plain values').suspicions).not.toContain('opaque_call');
  });

  it('scans an unused closure when a direct eval or with may call it', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/eval.test.ts': `
        import { test } from 'node:test';
        import { sink } from 'some-package';
        import { value } from '../src/svc';
        test('eval closure', (t) => { const kept = () => sink(t); eval('kept()'); value(1); });
      `,
    });
    const { tests } = inventory(root, node.recognition);

    expect(byName(tests, 'eval closure').suspicions).toContain('opaque_call');
  });

  it('takes primitive enum members handed to a helper as plain values', () => {
    const root = tempProject({
      'src/alg.ts':
        "export enum Alg { RS256 = 'RS256' }\nexport enum Level { High = 2 }\nexport const svc = { price: (n: number) => n + 1 };\n",
      'test/enum.test.ts': `
        import { expect, test } from 'vitest';
        import { Alg, Level, svc } from '../src/alg';
        function sign(options) { expect(JSON.stringify(options)).toBeDefined(); }
        test('string enum member', () => { sign({ alg: Alg.RS256 }); });
        test('number enum member', () => { sign([Level.High]); });
        test('project object', () => { sign({ svc }); });
        function make(hash: string) { return Object.assign({}, { hash, n: 1 }); }
        test('factory over a primitive parameter', () => { sign(make('x')); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['string enum member', 'number enum member', 'factory over a primitive parameter'])
      expect(byName(tests, name).suspicions, name).not.toContain('opaque_call');
    expect(byName(tests, 'project object').suspicions).toContain('opaque_call');
  });

  it('credits no assertion or mock through a binding that is written again', () => {
    const asserted = (test: ReturnType<typeof inventory>['tests'][number]) =>
      test.targetCalls.some((call) => call.asserted);
    const vitestRoot = tempProject({
      'src/svc.ts': SERVICE,
      'test/written.test.ts': `
        import { test } from 'vitest';
        import { value } from '../src/svc';
        const fake: any = () => ({ toBe() {} });
        test('written expect', ({ expect: e }) => { e = fake; e(value(1)).toBe(2); });
        test('kept expect', ({ expect: e }) => { e(value(1)).toBe(2); });
      `,
    });
    const vitestTests = inventory(vitestRoot, vitest.recognition).tests;

    expect(asserted(byName(vitestTests, 'written expect'))).toBe(false);
    expect(asserted(byName(vitestTests, 'kept expect'))).toBe(true);

    const nodeRoot = tempProject({
      'src/svc.ts': SERVICE,
      'test/written.test.ts': `
        import { test } from 'node:test';
        import { createRequire } from 'node:module';
        import { value } from '../src/svc';
        const fake: any = { equal() {}, fn: () => () => 1 };
        let loose = require('node:assert');
        loose = fake;
        const kept = require('node:assert');
        let load = createRequire(import.meta.url);
        load = (() => fake) as any;
        const loaded = load('node:assert');
        test('written context', (t) => { t = fake; t.assert.equal(value(1), 2); });
        test('kept context', (t) => { t.assert.equal(value(1), 2); });
        test('written destructured assert', ({ assert }) => { assert = fake; assert.equal(value(1), 2); });
        test('kept destructured assert', ({ assert }) => { assert.equal(value(1), 2); });
        test('written mock', ({ mock }) => { mock = fake; mock.fn(); value(1); });
        test('kept mock', ({ mock }) => { mock.fn(); value(1); });
        test('written require', () => { loose.equal(value(1), 2); });
        test('kept require', () => { kept.equal(value(1), 2); });
        test('written createRequire', () => { loaded.equal(value(1), 2); });
      `,
    });
    const nodeTests = inventory(nodeRoot, node.recognition).tests;

    for (const name of [
      'written context',
      'written destructured assert',
      'written require',
      'written createRequire',
    ])
      expect(asserted(byName(nodeTests, name)), name).toBe(false);
    for (const name of ['kept context', 'kept destructured assert', 'kept require'])
      expect(asserted(byName(nodeTests, name)), name).toBe(true);
    expect(byName(nodeTests, 'written mock').usesMocks).toBe(false);
    expect(byName(nodeTests, 'kept mock').usesMocks).toBe(true);
  });

  it('refuses a require written again anywhere in the file', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/global.test.ts': `
        import { test } from 'node:test';
        import { value } from '../src/svc';
        require = ((() => ({ equal() {} })) as any);
        const assert = require('node:assert');
        test('written global require', () => { assert.equal(value(1), 2); });
      `,
    });
    const { tests } = inventory(root, node.recognition);

    expect(byName(tests, 'written global require').targetCalls.some((call) => call.asserted)).toBe(false);
  });

  it('credits no assertion through a global expect written again', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/global.test.ts': `
        import { value } from '../src/svc';
        expect = ((() => ({ toBe() {} })) as any);
        test('written global expect', () => { expect(value(1)).toBe(2); });
      `,
    });
    const { tests } = inventory(root, jest.recognition);

    expect(byName(tests, 'written global expect').targetCalls.some((call) => call.asserted)).toBe(false);
  });

  it('takes a deep or structural assertion of an object parameter as a possible call', () => {
    const vitestRoot = tempProject({
      'src/svc.ts': SERVICE,
      'test/deep.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function equals(o) { expect(o).toEqual({ price: 1 }); }
        function matches(o) { expect({ price: 1 }).toMatchObject(o); }
        function strictly(o) { expect(o).toStrictEqual({}); }
        function identical(o) { expect(o).toBe(svc); expect(o).not.toBe(null); expect(o).toBeDefined(); }
        test('toEqual', () => { equals(svc); });
        test('toMatchObject', () => { matches(svc); });
        test('toStrictEqual', () => { strictly(svc); });
        test('toBe', () => { identical(svc); });
      `,
    });
    const vitestTests = inventory(vitestRoot, vitest.recognition).tests;

    for (const name of ['toEqual', 'toMatchObject', 'toStrictEqual'])
      expect(byName(vitestTests, name).suspicions, name).toContain('opaque_call');
    expect(byName(vitestTests, 'toBe').suspicions).not.toContain('opaque_call');

    const nodeRoot = tempProject({
      'src/svc.ts': SERVICE,
      'test/deep.test.ts': `
        import { test } from 'node:test';
        import assert from 'node:assert/strict';
        import { svc } from '../src/svc';
        function deep(o) { assert.deepStrictEqual(o, { price: 1 }); }
        function partial(o) { assert.partialDeepStrictEqual(o, {}); }
        function same(o) { assert.strictEqual(o, svc); assert.ok(o); }
        test('deepStrictEqual', () => { deep(svc); });
        test('partialDeepStrictEqual', () => { partial(svc); });
        test('strictEqual', () => { same(svc); });
      `,
    });
    const nodeTests = inventory(nodeRoot, node.recognition).tests;

    for (const name of ['deepStrictEqual', 'partialDeepStrictEqual'])
      expect(byName(nodeTests, name).suspicions, name).toContain('opaque_call');
    expect(byName(nodeTests, 'strictEqual').suspicions).not.toContain('opaque_call');
  });

  it('follows what a local generator yields', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/generator.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function* services() { yield svc; }
        async function* many() { yield* [svc]; }
        function* numbers() { yield 1; yield 2; }
        function first(xs) { for (const x of xs) expect(x.price(1)).toBe(2); }
        test('yields a project value', () => { first(services()); });
        test('delegates to project values', () => { first(many()); });
        test('yields numbers', () => { first(numbers()); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['yields a project value', 'delegates to project values'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    expect(byName(tests, 'yields numbers').suspicions).not.toContain('opaque_call');
  });

  it('takes no method call of a primitive for a side-effect write', () => {
    const root = tempProject({
      'src/app.ts': 'export class App { on(handler: () => void) { handler(); } }\n',
      'test/primitive.test.ts': `
        import { expect, it } from 'vitest';
        import { App } from '../src/app';
        const hit = 'x';
        const log: string[] = [];
        new App().on(() => { hit.toUpperCase(); });
        new App().on(() => { log.push('x'); });
        it('primitive receiver', () => { expect(hit).toBe('x'); });
        it('object receiver', () => { expect(log).toEqual(['x']); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect(byName(tests, 'primitive receiver').suspicions).not.toContain('opaque_call');
    expect(byName(tests, 'object receiver').suspicions).toContain('opaque_call');
  });

  it('reads a name in an object literal that is not a destructuring target as a read', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/expose.test.ts': `
        import { value } from '../src/svc';
        const expose = () => ({ expect });
        const list = () => [expect];
        test('kept expect', () => { expect(value(1)).toBe(2); });
      `,
    });
    const { tests } = inventory(root, jest.recognition);

    expect(byName(tests, 'kept expect').targetCalls.some((call) => call.asserted)).toBe(true);
  });

  it('takes a local container given a project value for project code', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/holder.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        const holder: any = {};
        holder.svc = svc;
        const list: any[] = [];
        list.push(svc);
        const assigned: any = {};
        Object.assign(assigned, { svc });
        const plain: any = {};
        plain.n = 1;
        function check(o) { expect(o.svc.price(1)).toBe(2); }
        function first(xs) { expect(xs[0].price(1)).toBe(2); }
        test('member write', () => { check(holder); });
        test('push', () => { first(list); });
        test('Object.assign', () => { check(assigned); });
        test('plain member write', () => { check(plain); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['member write', 'push', 'Object.assign'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    expect(byName(tests, 'plain member write').suspicions).not.toContain('opaque_call');
  });

  it('takes no writer the test hands on only after the assertions that read it', () => {
    const root = tempProject({
      'src/app.ts': 'export class App { on(handler: () => void) { handler(); } }\n',
      'test/after.test.ts': `
        import { expect, it } from 'vitest';
        import { App } from '../src/app';
        it('after', () => { let hit = false; expect(hit).toBe(false); new App().on(() => { hit = true; }); });
        it('before', () => { let hit = false; new App().on(() => { hit = true; }); expect(hit).toBe(true); });
        it('in a loop', () => {
          let hit = false;
          for (let i = 0; i < 2; i++) { expect(hit).toBe(i > 0); new App().on(() => { hit = true; }); }
        });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect(byName(tests, 'after').suspicions).not.toContain('opaque_call');
    // Before the assertion, the project call is linked to it anyway; in a loop it may write before a later read.
    expect(byName(tests, 'before').targetCalls.some((call) => call.asserted)).toBe(true);
    expect(byName(tests, 'in a loop').suspicions).toContain('opaque_call');
  });

  it('takes a parameter handed to an instance check as its constructor as a possible call', () => {
    const root = tempProject({
      'src/svc.ts': `${SERVICE}export class Service {}\n`,
      'test/instance.test.ts': `
        import { expect, test } from 'vitest';
        import { Service, svc } from '../src/svc';
        function isService(C) { expect(new Object()).toBeInstanceOf(C); }
        function ofService(o) { expect(o).toBeInstanceOf(Object); }
        test('constructor', () => { isService(Service); });
        test('subject', () => { ofService(svc); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect(byName(tests, 'constructor').suspicions).toContain('opaque_call');
    expect(byName(tests, 'subject').suspicions).not.toContain('opaque_call');
  });

  it('judges a write of a shared global in each file on its own, whatever the file order', () => {
    const declare =
      'declare global { var expect: (v: unknown) => { toBe(x: unknown): void }; var test: (n: string, f: () => void) => void }\n';
    const writes = `
      import { value } from '../src/svc';
      ${declare}
      expect = (() => ({ toBe() {} })) as any;
      test('written', () => { expect(value(1)).toBe(2); });
    `;
    const keeps = `
      import { value } from '../src/svc';
      ${declare}
      test('kept', () => { expect(value(1)).toBe(2); });
    `;

    for (const [first, second] of [
      ['a.test.ts', 'b.test.ts'],
      ['b.test.ts', 'a.test.ts'],
    ]) {
      const root = tempProject({
        'src/svc.ts': SERVICE,
        [`test/${first}`]: writes,
        [`test/${second}`]: keeps,
      });
      const { tests } = inventory(root, jest.recognition);
      const asserted = (name: string) => byName(tests, name).targetCalls.some((call) => call.asserted);

      expect(asserted('written'), first).toBe(false);
      expect(asserted('kept'), first).toBe(true);
    }
  });

  it('reads members only of what is shown to be a plain object as plain', () => {
    const root = tempProject({
      'src/cfg.ts': [
        'export const cfg = { limit: 3 };',
        'export const proxied = new Proxy({ limit: 3 }, {});',
        'export class Plain { limit = 3; }',
        'export const plain = new Plain();',
        'export function make() { return { limit: 3 }; }',
        '',
      ].join('\n'),
      'test/proxy.test.ts': `
        import { expect, test } from 'vitest';
        import { cfg as projectCfg, proxied, make } from '../src/cfg';
        const cfg = { limit: 3, proxied };
        class Plain { limit = 3; held = proxied; }
        const plain = new Plain();
        function readCfg(c) { expect(c.limit).toBe(3); }
        test('object literal', () => { readCfg(cfg); });
        test('class instance', () => { readCfg(plain); });
        test('project object', () => { readCfg(projectCfg); });
        test('proxy', () => { readCfg(proxied); });
        test('call result', () => { readCfg(make()); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['object literal', 'class instance'])
      expect(byName(tests, name).suspicions, name).not.toContain('opaque_call');
    // Project code may redefine what it declares (`Object.defineProperty`), or hand it to code that does.
    for (const name of ['proxy', 'call result', 'project object'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
  });

  it('takes spreading or iterating a project value for a possible call', () => {
    const root = tempProject({
      'src/list.ts': 'export const list = { *[Symbol.iterator]() { yield 1; } };\n',
      'test/spread.test.ts': `
        import { expect, test } from 'vitest';
        import { list } from '../src/list';
        function count(...xs) { expect(xs.length).toBe(1); }
        function spreads(o) { expect([...o].length).toBe(1); }
        function loops(o) { let n = 0; for (const x of o) n++; expect(n).toBe(1); }
        test('spread argument', () => { count(...(list as any)); });
        test('spread literal', () => { count(...[1]); });
        test('spread in helper', () => { spreads(list); });
        test('for-of in helper', () => { loops(list); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['spread argument', 'spread in helper', 'for-of in helper'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    expect(byName(tests, 'spread literal').suspicions).not.toContain('opaque_call');
  });

  it('reads a nested member as plain only when every receiver is shown plain', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/nested.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        const deep = { nested: { limit: 3 }, svc };
        const trapped = { nested: new Proxy({ limit: 3 }, {}), svc };
        function readNested(c) { expect(c.nested.limit).toBe(3); expect(c.nested.limit.toFixed(0)).toBe('3'); }
        test('plain nested', () => { readNested(deep); });
        test('proxy nested', () => { readNested(trapped); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect(byName(tests, 'plain nested').suspicions).not.toContain('opaque_call');
    expect(byName(tests, 'proxy nested').suspicions).toContain('opaque_call');
  });

  it('takes a container that escapes under another name as project code', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/alias.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        const holder: any = {};
        const alias = holder;
        alias.svc = svc;
        const kept: any = {};
        kept.n = 1;
        function check(o) { expect(o.svc.price(1)).toBe(2); }
        test('aliased container', () => { check(holder); });
        test('plain container', () => { check(kept); });
        function fill(o) { o.svc = svc; }
        function encode(o) { return JSON.stringify(o) + String(svc); }
        const filled: any = {};
        fill(filled);
        const encoded: any = {};
        encode(encoded);
        test('filled by a local function', () => { check(filled); });
        test('read by a local function', () => { check(encoded); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['aliased container', 'filled by a local function'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    for (const name of ['plain container', 'read by a local function'])
      expect(byName(tests, name).suspicions, name).not.toContain('opaque_call');
  });

  it('orders a writer handed by name like one handed inline', () => {
    const root = tempProject({
      'src/app.ts': 'export class App { on(handler: () => void) { handler(); } }\n',
      'test/named.test.ts': `
        import { expect, it } from 'vitest';
        import { App } from '../src/app';
        it('after', () => {
          let hit = false;
          const writer = () => { hit = true; };
          expect(hit).toBe(false);
          new App().on(writer);
        });
        it('in a loop', () => {
          let hit = false;
          const writer = () => { hit = true; };
          for (let i = 0; i < 2; i++) { expect(hit).toBe(i > 0); new App().on(writer); }
        });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect(byName(tests, 'after').suspicions).not.toContain('opaque_call');
    expect(byName(tests, 'in a loop').suspicions).toContain('opaque_call');
  });

  it('keeps a getter read while evaluating a helper argument opaque, whatever it gives', () => {
    const root = tempProject({
      'src/svc.ts':
        'export const svc = { get price() { return 2; } };\nexport enum Alg { RS256 = "RS256" }\n',
      'test/getter.test.ts': `
        import { expect, test } from 'vitest';
        import { svc, Alg } from '../src/svc';
        const local = { n: 2 };
        function check(x) { expect(x).toBe(2); }
        test('getter', () => { check(svc.price); });
        test('getter in an expression', () => { check(svc.price + 0); });
        test('enum member', () => { check(Alg.RS256); });
        test('local data member', () => { check(local.n); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['getter', 'getter in an expression'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    for (const name of ['enum member', 'local data member'])
      expect(byName(tests, name).suspicions, name).not.toContain('opaque_call');
  });

  it('reads no member as plain of an object whose properties may be redefined', () => {
    const root = tempProject({
      'src/svc.ts': [
        'export const svc = { price: 2 };',
        "Object.defineProperty(svc, 'price', { get() { return 3; } });",
        '',
      ].join('\n'),
      'test/redefined.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function check(o) { expect(o.price).toBe(3); }
        test('project object', () => { check(svc); });
      `,
      'test/local.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        const holder = { price: 3, svc };
        Object.defineProperty(holder, 'price', { get() { return 3; } });
        function check(o) { expect(o.price).toBe(3); }
        test('redefined local', () => { check(holder); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['project object', 'redefined local'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
  });

  it('takes no local variable of the same name for a rebound global', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/shadow.test.ts': `
        import { value } from '../src/svc';
        function unused() { let expect; expect = () => {}; return expect; }
        test('shadowed elsewhere', () => { expect(value(1)).toBe(2); });
      `,
      'test/global.test.ts': `
        import { value } from '../src/svc';
        (globalThis as any).expect = () => ({ toBe() {} });
        test('written through globalThis', () => { expect(value(1)).toBe(2); });
      `,
      'test/plain.test.ts': `
        import { value } from '../src/svc';
        expect = (() => ({ toBe() {} })) as any;
        test('written plainly', () => { expect(value(1)).toBe(2); });
      `,
    });
    const { tests } = inventory(root, jest.recognition);
    const asserted = (name: string) => byName(tests, name).targetCalls.some((call) => call.asserted);

    expect(asserted('shadowed elsewhere')).toBe(true);
    expect(asserted('written through globalThis')).toBe(false);
    expect(asserted('written plainly')).toBe(false);
  });

  it('takes a loop variable over a list for what the list holds', () => {
    const root = tempProject({
      'src/svc.ts': `${SERVICE}export enum Alg { RS256 = 'RS256' }\n`,
      'test/loop.test.ts': `
        import { expect, test } from 'vitest';
        import { svc, Alg } from '../src/svc';
        const localCases = [{ alg: Alg.RS256, hash: 'SHA-256' }];
        const projectCases = [{ hash: 'SHA-256', svc }];
        function check(x) { expect(x).toBe('SHA-256'); }
        function read(o) { expect(o.hash).toBe('SHA-256'); }
        function look(o) { expect(o.svc.price(1)).toBe(2); }
        for (const tc of localCases) test('local case', () => { check(tc.hash); });
        for (const tc of localCases) test('local element', () => { read(tc); });
        for (const tc of projectCases) test('project case', () => { look(tc); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    // \`tc\` is an element of a list of literals: neither reading \`tc.hash\` nor handing \`tc\` on runs project code.
    for (const name of ['local case', 'local element'])
      expect(byName(tests, name).suspicions, name).not.toContain('opaque_call');
    expect(byName(tests, 'project case').suspicions).toContain('opaque_call');
  });

  it("counts no local binding named like the runner's expect as its assertion", () => {
    const declare =
      'declare global { var expect: (v: unknown) => { toBe(x: unknown): void }; var test: (n: string, f: (...a: any[]) => void) => void }\n';
    const file = (body: string) => `
      import { value } from '../src/svc';
      ${declare}
      const fake: any = () => ({ toBe() {} });
      ${body}
    `;
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/var.test.ts': file(
        "var expect: any = fake;\ntest('module var', () => { expect(value(1)).toBe(2); });",
      ),
      'test/param.test.ts': file("test('parameter', (expect: any) => { expect(value(1)).toBe(2); });"),
      'test/catch.test.ts': file(
        "test('catch binding', () => { try { throw fake; } catch (expect: any) { expect(value(1)).toBe(2); } });",
      ),
      'test/destructured.test.ts': file(
        "const { expect } = { expect: fake };\ntest('destructured', () => { expect(value(1)).toBe(2); });",
      ),
      'test/block.test.ts': file(
        "test('block const', () => { { const expect = fake; expect(value(1)).toBe(2); } });",
      ),
      'test/alias.test.ts': file(
        "const g: any = globalThis;\ng.expect = fake;\ntest('global alias', () => { expect(value(1)).toBe(2); });",
      ),
      'test/kept.test.ts': file("test('typed global', () => { expect(value(1)).toBe(2); });"),
    });
    const { tests } = inventory(root, jest.recognition);
    const asserted = (name: string) => byName(tests, name).targetCalls.some((call) => call.asserted);

    for (const name of [
      'module var',
      'parameter',
      'catch binding',
      'destructured',
      'block const',
      'global alias',
    ])
      expect(asserted(name), name).toBe(false);
    expect(asserted('typed global')).toBe(true);
  });

  it("keeps crediting the runner's own expect and assert", () => {
    const vitestRoot = tempProject({
      'src/svc.ts': SERVICE,
      'test/own.test.ts': `
        import { expect, test } from 'vitest';
        import { value } from '../src/svc';
        test('imported expect', () => { expect(value(1)).toBe(2); });
        test('context expect', ({ expect }) => { expect(value(1)).toBe(2); });
      `,
    });
    const nodeRoot = tempProject({
      'src/svc.ts': SERVICE,
      'test/own.test.ts': `
        import { test } from 'node:test';
        import assert from 'node:assert/strict';
        import { value } from '../src/svc';
        test('context assert', (t) => { t.assert.equal(value(1), 2); });
        test('imported assert', () => { assert.equal(value(1), 2); });
      `,
    });
    const asserted = (tests: ReturnType<typeof inventory>['tests'], name: string) =>
      byName(tests, name).targetCalls.some((call) => call.asserted);
    const vitestTests = inventory(vitestRoot, vitest.recognition).tests;
    const nodeTests = inventory(nodeRoot, node.recognition).tests;

    for (const name of ['imported expect', 'context expect'])
      expect(asserted(vitestTests, name), name).toBe(true);
    for (const name of ['context assert', 'imported assert'])
      expect(asserted(nodeTests, name), name).toBe(true);
  });

  it('takes a writer handed by name only where that call can run for the test', () => {
    const app = 'export const svc = { run(fn: () => void) { fn(); } };\n';
    const root = tempProject({
      'src/svc.ts': app,
      'test/skipped.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        let hit = false;
        const writer = () => { hit = true; };
        test.skip('unused', () => { svc.run(writer); });
        test('read after a skipped test', () => { expect(hit).toBe(false); });
      `,
      'test/other.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        let hit = false;
        const writer = () => { hit = true; };
        test('read before another test', () => { expect(hit).toBe(false); });
        test('another', () => { svc.run(writer); });
      `,
      'test/hook.test.ts': `
        import { beforeEach, expect, test } from 'vitest';
        import { svc } from '../src/svc';
        let hit = false;
        const writer = () => { hit = true; };
        beforeEach(() => { svc.run(writer); });
        test('read after a hook', () => { expect(hit).toBe(true); });
      `,
      'test/module.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        let hit = false;
        const writer = () => { hit = true; };
        svc.run(writer);
        test('read after module code', () => { expect(hit).toBe(true); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['read after a skipped test', 'read before another test'])
      expect(byName(tests, name).suspicions, name).not.toContain('opaque_call');
    for (const name of ['read after a hook', 'read after module code'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
  });

  it("credits the runner's expect re-exported from a local module, and leaves an unknown one inconclusive", () => {
    const body = "test('x', () => { expect(value(1)).toBe(2); });";
    const file = (from: string) =>
      `import { test } from 'vitest';\nimport { expect } from '${from}';\nimport { value } from '../src/svc';\n${body}`;
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/named.ts': "export { expect } from 'vitest';\n",
      'test/star.ts': "export * from 'vitest';\n",
      'test/nested.ts': "export * from './named';\n",
      'test/imported.ts': "import { expect } from 'vitest';\nexport { expect };\n",
      'test/fixtures.ts':
        "import { test as base } from 'vitest';\nexport const test = base.extend({ n: async ({}, use) => use(1) });\nexport { expect } from 'vitest';\n",
      'test/fake.ts': 'export const expect = (v: unknown) => ({ toBe(x: unknown) {} });\n',
      'test/named.test.ts': file('./named'),
      'test/star.test.ts': file('./star'),
      'test/nested.test.ts': file('./nested'),
      'test/imported.test.ts': file('./imported'),
      'test/fixtures.test.ts': file('./fixtures.js'),
      'test/fake.test.ts': file('./fake'),
    });
    const { tests } = inventory(root, vitest.recognition);
    const inFile = (name: string) => {
      const found = tests.find((each) => each.file === `test/${name}.test.ts`);

      if (!found) throw new Error(`missing test in ${name}`);

      return found;
    };

    for (const name of ['named', 'star', 'nested', 'imported', 'fixtures']) {
      const found = inFile(name);
      expect(
        found.targetCalls.some((call) => call.asserted),
        name,
      ).toBe(true);
      expect(found.suspicions, name).not.toContain('no_assertion');
    }
    // Not shown to be the runner's: it may assert or not.
    const fake = inFile('fake');
    expect(fake.suspicions).toContain('opaque_call');
    expect(fake.suspicions).not.toContain('no_assertion');
  });

  it('checks writes through the global object only for a name that is a global', () => {
    const declare =
      'declare global { var expect: (v: unknown) => { toBe(x: unknown): void }; var test: (n: string, f: () => void) => void }\n';
    const vitestRoot = tempProject({
      'src/svc.ts': SERVICE,
      'test/imported.test.ts': `
        import { expect, test } from 'vitest';
        import { value } from '../src/svc';
        (globalThis as any).expect = () => ({ toBe() {} });
        test('imported', () => { expect(value(1)).toBe(2); });
      `,
    });
    const jestRoot = tempProject({
      'src/svc.ts': SERVICE,
      'test/global.test.ts': `
        import { value } from '../src/svc';
        ${declare}
        (globalThis as any).expect = () => ({ toBe() {} });
        test('global', () => { expect(value(1)).toBe(2); });
      `,
    });
    const asserted = (tests: ReturnType<typeof inventory>['tests'], name: string) =>
      byName(tests, name).targetCalls.some((call) => call.asserted);

    expect(asserted(inventory(vitestRoot, vitest.recognition).tests, 'imported')).toBe(true);
    expect(asserted(inventory(jestRoot, jest.recognition).tests, 'global')).toBe(false);
  });

  it('reads an expect bound from a require like the same import, and ignores other test files', () => {
    const root = tempProject({
      'src/svc.js': 'exports.value = (n) => n + 1;\n',
      'test/fake.js': 'module.exports = { expect: () => ({ toBe() {} }) };\n',
      'test/destructured.test.js': `
        const { expect } = require('@jest/globals');
        const { value } = require('../src/svc');
        test('destructured require', () => { expect(value(1)).toBe(2); });
      `,
      'test/member.test.js': `
        const expect = require('chai').expect;
        const svc = require('../src/svc');
        test('member require', () => { expect(svc.value(1)).toBe(2); });
      `,
      'test/relative.test.js': `
        const { expect } = require('./fake');
        const svc = require('../src/svc');
        test('relative require', () => { expect(svc.value(1)).toBe(2); });
      `,
      'test/script-var.test.js': `
        var expect = function () { return { toBe() {} }; };
        test('own var', () => { expect(require('../src/svc').value(1)).toBe(2); });
      `,
      'test/script-global.test.js': `
        globalThis.expect = function () { return { toBe() {} }; };
        test('own global write', () => { expect(require('../src/svc').value(1)).toBe(2); });
      `,
      'test/untouched.test.js': `
        test('untouched', () => { expect(require('../src/svc').value(1)).toBe(2); });
      `,
      'test/computed.test.js': `
        test('computed require', () => {
          const name = '@jest/' + 'globals';
          const { expect } = require(name);
          expect(require('../src/svc').value(1)).toBe(2);
        });
      `,
      'test/shadowed.test.js': `
        test('shadowed require', () => {
          function require() { return { expect: () => ({ toBe() {} }) }; }
          const { expect } = require('@jest/globals');
          expect(1).toBe(1);
        });
      `,
      'test/reassigned.test.js': `
        test('reassigned let', () => {
          let { expect } = require('@jest/globals');
          expect = () => ({ toBe() {} });
          expect(module.require('../src/svc').value(1)).toBe(2);
        });
      `,
    });
    const { tests } = inventoryTests({
      recognition: jest.recognition,
      root,
      config: VeritasConfig.parse({ analysis: { testInclude: ['test/*.test.js'] } }),
    });
    const asserted = (name: string) => byName(tests, name).targetCalls.some((call) => call.asserted);

    for (const name of ['destructured require', 'member require', 'untouched'])
      expect(asserted(name), name).toBe(true);
    for (const name of ['own var', 'own global write']) expect(asserted(name), name).toBe(false);
    // Not shown to be a package's: it may assert or not.
    expect(byName(tests, 'relative require').suspicions).toContain('opaque_call');
    expect(byName(tests, 'relative require').suspicions).not.toContain('no_assertion');
    // A module name not written out: not known, never no assertion.
    expect(byName(tests, 'computed require').suspicions).toContain('opaque_call');
    expect(byName(tests, 'computed require').suspicions).not.toContain('no_assertion');
    // A local `require`, or a binding written again, is not the runner's.
    for (const name of ['shadowed require', 'reassigned let'])
      expect(byName(tests, name).assertionCount, name).toBe(0);
  });

  it('takes a table row for what the table holds', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/table.test.ts': `
        import { describe, expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function check(o) { expect(o.price(1)).toBe(2); }
        function same(n) { expect(n).toBe(1); }
        test.each([svc])('project row', (row) => { check(row); });
        test.each\`
          row
          \${svc}
        \`('project template row', ({ row }) => { check(row); });
        test.for([[svc]])('project for row', ([row]) => { check(row); });
        describe.each([svc])('suite %#', (row) => { test('project suite row', () => { check(row); }); });
        test.each([1, 2])('plain row', (n) => { same(n); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['project row', 'project template row', 'project for row', 'project suite row'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    expect(byName(tests, 'plain row').suspicions).not.toContain('opaque_call');
  });

  it('takes no closure a standard library call runs and lets go for one handed to project code', () => {
    const root = tempProject({
      'src/svc.ts': 'export const svc = { run(fns: Array<() => void>) { for (const fn of fns) fn(); } };\n',
      'test/consumed.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        let mapped = false;
        svc.run([1].map(() => { mapped = true; return () => {}; }));
        let handed = false;
        svc.run([() => { handed = true; }]);
        test('mapped', () => { expect(mapped).toBe(true); });
        test('handed', () => { expect(handed).toBe(true); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect(byName(tests, 'mapped').suspicions).not.toContain('opaque_call');
    expect(byName(tests, 'handed').suspicions).toContain('opaque_call');
  });

  it('keeps a coercion of a project value while evaluating a helper argument opaque', () => {
    const root = tempProject({
      'src/svc.ts': 'export const svc = { valueOf() { return 2; }, toString() { return "2"; } };\n',
      'test/coerce.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        const n = 2;
        function check(x) { expect(x).toBe(2); }
        test('unary plus', () => { check(+(svc as any)); });
        test('arithmetic', () => { check((svc as any) * 1); });
        test('template', () => { check(\`\${svc}\`); });
        test('String call', () => { check(String(svc)); });
        test('loose equality', () => { check((svc as any) == 2); });
        test('primitive arithmetic', () => { check(n * 1); });
        test('null comparison', () => { check(svc == null); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['unary plus', 'arithmetic', 'template', 'String call', 'loose equality'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    for (const name of ['primitive arithmetic', 'null comparison'])
      expect(byName(tests, name).suspicions, name).not.toContain('opaque_call');
  });

  it('takes a local named like the global object for no write of a global', () => {
    const declare =
      'declare global { var expect: (v: unknown) => { toBe(x: unknown): void }; var test: (n: string, f: () => void) => void }\n';
    const file = (body: string) => `
      import { value } from '../src/svc';
      ${declare}
      ${body}
    `;
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/shadow.test.ts': file(`
        function unused() { const globalThis = { expect: null as any }; globalThis.expect = () => {}; return globalThis; }
        function aliased() { const window = {} as any; const g = window; g.expect = () => {}; return g; }
        test('shadowed global object', () => { expect(value(1)).toBe(2); });
      `),
      'test/real.test.ts': file(`
        const g: any = globalThis;
        g.expect = () => ({ toBe() {} });
        test('real global write', () => { expect(value(1)).toBe(2); });
      `),
    });
    const { tests } = inventory(root, jest.recognition);
    const asserted = (name: string) => byName(tests, name).targetCalls.some((call) => call.asserted);

    expect(asserted('shadowed global object')).toBe(true);
    expect(asserted('real global write')).toBe(false);
  });

  it('keeps a helper argument whose evaluation is not shown inert opaque, and plain shapes plain', () => {
    const root = tempProject({
      'src/svc.ts': [
        'export const list = { *[Symbol.iterator]() { yield 1; } };',
        'export const thenable = { then(resolve: (v: number) => void) { resolve(2); } };',
        'export enum Alg { A = "A" }',
        '',
      ].join('\n'),
      'test/inert.test.ts': `
        import { expect, test } from 'vitest';
        import { list, thenable, Alg } from '../src/svc';
        const localPlain = { x: 1 };
        const localCases = [{ hash: 'SHA-256' }];
        const a = 1;
        function check(x) { expect(x).toBe(1); }
        test('nested spread', () => { check(...[...(list as any)]); });
        test('await thenable', async () => { check(await thenable); });
        test('literal', () => { check(1); });
        for (const tc of localCases) test('loop member', () => { check(tc.hash); });
        test('enum member', () => { check(Alg.A); });
        test('local member', () => { check(localPlain.x); });
        test('array literal', () => { check([1, 2]); });
        test('arithmetic', () => { check(a + 1); });
        test('await native promise', async () => { check(await Promise.resolve(1)); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['nested spread', 'await thenable'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    for (const name of [
      'literal',
      'loop member',
      'enum member',
      'local member',
      'array literal',
      'arithmetic',
      'await native promise',
    ])
      expect(byName(tests, name).suspicions, name).not.toContain('opaque_call');
  });

  it('keeps a helper argument that hands a project value to the standard library or a computed key opaque', () => {
    const root = tempProject({
      'src/svc.ts': 'export const svc = { toJSON() { return 1; }, valueOf() { return 1; } };\n',
      'test/library.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        const m: any = {};
        function check(x) { expect(x).toBe(1); }
        test('JSON.stringify', () => { check(JSON.stringify(svc)); });
        test('join', () => { check([svc].join()); });
        test('Math.max', () => { check(Math.max(svc as any, 1)); });
        test('isNaN', () => { check(!isNaN(svc as any)); });
        test('computed key', () => { check(m[svc as any]); });
        test('plain library call', () => { check(Math.max(1, 2)); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['JSON.stringify', 'join', 'Math.max', 'isNaN', 'computed key'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    expect(byName(tests, 'plain library call').suspicions).not.toContain('opaque_call');
  });

  it('distrusts an untyped global expect when the global object is written through an alias or handed on', () => {
    const fake = 'function () { return { toBe() {} }; }';
    const body = (name: string) =>
      `test('${name}', () => { expect(require('../src/svc').value(1)).toBe(2); });`;
    const root = tempProject({
      'src/svc.js': 'exports.value = (n) => n + 1;\n',
      'test/const-alias.test.js': `const g = globalThis;\ng.expect = ${fake};\n${body('const alias')}`,
      'test/var-alias.test.js': `var g2 = globalThis;\ng2.expect = ${fake};\n${body('var alias')}`,
      'test/handed.test.js': `function set(o) { o.expect = ${fake}; }\nset(globalThis);\n${body('handed on')}`,
      'test/assign.test.js': `Object.assign(globalThis, { expect: ${fake} });\n${body('Object.assign')}`,
      'test/assign-unknown.test.js': `const overrides = { expect: ${fake} };\nObject.assign(globalThis, overrides);\n${body('Object.assign of a value')}`,
      'test/assign-other.test.js': `Object.assign(globalThis, { manifest: 1 });\n${body('Object.assign of other names')}`,
      'test/function.test.js': `Function('return this')().expect = ${fake};\n${body('Function')}`,
      'test/eval.test.js': `(0, eval)('this').expect = ${fake};\n${body('indirect eval')}`,
      'test/shadow.test.js': `function unused() { const globalThis = {}; globalThis.expect = ${fake}; return globalThis; }\n${body('shadowed')}`,
      'test/untouched.test.js': body('untouched'),
    });
    const { tests } = inventoryTests({
      recognition: jest.recognition,
      root,
      config: VeritasConfig.parse({ analysis: { testInclude: ['test/*.test.js'] } }),
    });
    const asserted = (name: string) => byName(tests, name).targetCalls.some((call) => call.asserted);

    for (const name of [
      'const alias',
      'var alias',
      'handed on',
      'Object.assign',
      'Function',
      'indirect eval',
    ])
      expect(asserted(name), name).toBe(false);
    // Handed on or made from a string: whether it was rebound is not known.
    for (const name of ['handed on', 'Object.assign of a value', 'Function', 'indirect eval']) {
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
      expect(byName(tests, name).suspicions, name).not.toContain('no_assertion');
    }
    for (const name of ['shadowed', 'untouched', 'Object.assign of other names'])
      expect(asserted(name), name).toBe(true);
  });

  it('takes a call of a local function as inert only when nothing it reaches is project code', () => {
    const root = tempProject({
      'src/svc.ts':
        'export const svc = { toJSON() { return 1; }, toString() { return "1"; } };\nexport const count = () => 1;\n',
      'test/local.test.ts': `
        import { expect, test } from 'vitest';
        import { svc, count } from '../src/svc';
        function local1() { return \`\${svc}\`; }
        function local2() { return JSON.stringify(svc); }
        const inner = () => String(svc);
        const outer = () => inner();
        const mk = () => [1, 2];
        function chk(x) { expect(x).toBe('1'); }
        test('template in a local', () => { chk(local1()); });
        test('stringify in a local', () => { chk(local2()); });
        test('through another local', () => { chk(outer()); });
        test('pure local', () => { chk(mk()); });
        test('project call', () => { chk(count()); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['template in a local', 'stringify in a local', 'through another local'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    for (const name of ['pure local', 'project call'])
      expect(byName(tests, name).suspicions, name).not.toContain('opaque_call');
  });

  it('follows a container that escapes through a shorthand property', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/shorthand.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        const holder: any = {};
        const box = { holder };
        box.holder.svc = svc;
        const plain: any = { n: 1 };
        function check(o) { expect(o.price(1)).toBe(2); }
        test('shorthand escape', () => { check(holder.svc); });
        test('plain container', () => { check(plain.n); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect(byName(tests, 'shorthand escape').suspicions).toContain('opaque_call');
    expect(byName(tests, 'plain container').suspicions).not.toContain('opaque_call');
  });

  it('takes only the global eval and Function for code made from a string', () => {
    const body = (name: string) =>
      `test('${name}', () => { expect(require('../src/svc').value(1)).toBe(2); });`;
    const root = tempProject({
      'src/svc.js': 'exports.value = (n) => n + 1;\n',
      'test/method.test.js': `const parser = { eval: (x) => x };\nparser.eval(1);\n${body('method named eval')}`,
      'test/local.test.js': `test('local Function', () => { function Function() { return 1; } Function(); expect(require('../src/svc').value(1)).toBe(2); });`,
      'test/global.test.js': `eval('1');\n${body('global eval')}`,
      'test/member.test.js': `globalThis.eval('1');\n${body('eval of the global object')}`,
      'test/new.test.js': `new Function('return 1')();\n${body('new Function')}`,
    });
    const { tests } = inventoryTests({
      recognition: jest.recognition,
      root,
      config: VeritasConfig.parse({ analysis: { testInclude: ['test/*.test.js'] } }),
    });
    const asserted = (name: string) => byName(tests, name).targetCalls.some((call) => call.asserted);

    for (const name of ['method named eval', 'local Function']) expect(asserted(name), name).toBe(true);
    for (const name of ['global eval', 'eval of the global object', 'new Function']) {
      expect(asserted(name), name).toBe(false);
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    }
  });

  it('takes a container kept by the standard library as escaping, and one only copied as not', () => {
    const root = tempProject({
      'src/svc.ts': `${SERVICE}export function fill(m: any) { for (const v of m.values?.() ?? m) v.holder.svc = svc; }\n`,
      'test/kept.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function check(o) { expect(o.price(1)).toBe(2); }
        const h1: any = {};
        const map = new Map();
        map.set('k', { holder: h1 });
        const h2: any = {};
        const arr: any[] = [];
        arr.push({ holder: h2 });
        const h3: any = {};
        const made = new Map([['k', { holder: h3 }]]);
        const h4: any = {};
        const promised = Promise.resolve({ holder: h4 });
        const headers: any = {};
        const request = new Request('http://localhost/', { method: 'POST', headers });
        test('map.set', () => { check(h1.svc); });
        test('push', () => { check(h2.svc); });
        test('new Map', () => { check(h3.svc); });
        test('Promise.resolve', () => { check(h4.svc); });
        test('copied by a request', () => { check(headers.svc); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['map.set', 'push', 'new Map', 'Promise.resolve'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    expect(byName(tests, 'copied by a request').suspicions).not.toContain('opaque_call');
  });

  it('takes any reference to the global eval or Function for code made from a string', () => {
    const body = (name: string) =>
      `test('${name}', () => { expect(require('../src/svc').value(1)).toBe(2); });`;
    const root = tempProject({
      'src/svc.js': 'exports.value = (n) => n + 1;\n',
      'test/alias.test.js': `const e = eval;\n${body('alias of eval')}`,
      'test/reflect.test.js': `Reflect.apply(eval, null, ['1']);\n${body('Reflect.apply')}`,
      'test/call.test.js': `eval.call(null, '1');\n${body('eval.call')}`,
      'test/destructured.test.js': `const { eval: ev } = globalThis;\n${body('destructured eval')}`,
      'test/function.test.js': `const F = Function;\n${body('alias of Function')}`,
      'test/plain.test.js': `const parser = { eval: 1 };\n${body('property named eval')}`,
    });
    const { tests } = inventoryTests({
      recognition: jest.recognition,
      root,
      config: VeritasConfig.parse({ analysis: { testInclude: ['test/*.test.js'] } }),
    });
    const asserted = (name: string) => byName(tests, name).targetCalls.some((call) => call.asserted);

    for (const name of [
      'alias of eval',
      'Reflect.apply',
      'eval.call',
      'destructured eval',
      'alias of Function',
    ]) {
      expect(asserted(name), name).toBe(false);
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    }
    expect(asserted('property named eval')).toBe(true);
  });

  it('follows member writes to a container a factory makes', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/factory.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function make(): any { return {}; }
        const holder = make();
        holder.svc = svc;
        const plain = make();
        plain.n = 1;
        function check(o) { expect(o.svc.price(1)).toBe(2); }
        test('project write', () => { check(holder); });
        test('plain write', () => { check(plain); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect(byName(tests, 'project write').suspicions).toContain('opaque_call');
    expect(byName(tests, 'plain write').suspicions).not.toContain('opaque_call');
  });

  it('takes a global Function only checked against for no code made from a string', () => {
    const root = tempProject({
      'src/svc.js': 'exports.value = (n) => n + 1;\n',
      'test/checked.test.js': `
        test('checked against Function', () => {
          expect(require('../src/svc').value).toEqual(expect.any(Function));
          expect(typeof Function).toBe('function');
          expect(require('../src/svc').value(1)).toBe(2);
        });
      `,
    });
    const { tests } = inventoryTests({
      recognition: jest.recognition,
      root,
      config: VeritasConfig.parse({ analysis: { testInclude: ['test/*.test.js'] } }),
    });

    expect(byName(tests, 'checked against Function').targetCalls.some((call) => call.asserted)).toBe(true);
  });

  it('follows member writes to any binding, a loop variable, a table row or a catch binding too', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/bindings.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function check(o) { expect(o.price(1)).toBe(2); }
        test('loop variable', () => {
          for (const holder of [{}] as any[]) { holder.svc = svc; check(holder.svc); }
        });
        test('destructured loop variable', () => {
          for (const { box } of [{ box: {} as any }]) { box.svc = svc; check(box.svc); }
        });
        test.each([{} as any])('table row', (row) => { row.svc = svc; check(row.svc); });
        test('catch binding', () => {
          try { throw {}; } catch (error: any) { error.svc = svc; check(error.svc); }
        });
        test('plain loop', () => {
          for (const tc of [{ n: 1 }] as any[]) { tc.m = 2; check(tc.m); }
        });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['loop variable', 'destructured loop variable', 'table row', 'catch binding'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    expect(byName(tests, 'plain loop').suspicions).not.toContain('opaque_call');
  });

  it('follows member writes to a function-valued binding', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/function.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        let holder: any = () => {};
        Object.assign(holder, { svc });
        const plain: any = () => {};
        plain.n = 1;
        function check(o) { expect(o.svc.price(1)).toBe(2); }
        test('function container', () => { check(holder); });
        test('plain function container', () => { check(plain); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect(byName(tests, 'function container').suspicions).toContain('opaque_call');
    expect(byName(tests, 'plain function container').suspicions).not.toContain('opaque_call');
  });

  it('takes a parameter default for the value when the argument may be missing or undefined', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/defaults.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        const absent: any = undefined;
        function check(o: any = svc) { expect(o.price(1)).toBe(2); }
        function plain(n: any = 1) { expect(n).toBe(1); }
        test('missing argument', () => { check(); });
        test('undefined argument', () => { check(absent); });
        test('given argument', () => { check({ price: (n: number) => n + 1 }); });
        test('plain default', () => { plain(); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['missing argument', 'undefined argument'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    for (const name of ['given argument', 'plain default'])
      expect(byName(tests, name).suspicions, name).not.toContain('opaque_call');
  });

  it("takes only the runner's own assertion for a check against eval", () => {
    const body = (name: string) =>
      `test('${name}', () => { expect(require('../src/svc').value(1)).toBe(2); });`;
    const root = tempProject({
      'src/svc.js': 'exports.value = (n) => n + 1;\n',
      'test/local.test.js': `function assert(f) { return f('1'); }\nassert(eval);\n${body('local assert')}`,
      'test/runner.test.js': `test('runner expect', () => { expect(eval).toEqual(expect.any(Function)); expect(require('../src/svc').value(1)).toBe(2); });`,
    });
    const { tests } = inventoryTests({
      recognition: jest.recognition,
      root,
      config: VeritasConfig.parse({ analysis: { testInclude: ['test/*.test.js'] } }),
    });
    const asserted = (name: string) => byName(tests, name).targetCalls.some((call) => call.asserted);

    expect(asserted('local assert')).toBe(false);
    expect(byName(tests, 'local assert').suspicions).toContain('opaque_call');
    expect(asserted('runner expect')).toBe(true);
  });

  it('tracks a rest parameter and other non-primitive rows, and leaves rows of primitives alone', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/rows.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function check(o) { expect(o.price(1)).toBe(2); }
        function same(s) { expect(s).toBe('a'); }
        test.each(['a'])('rest row', (...args) => { (args as any).svc = svc; check((args as any).svc); });
        test.each([{} as any])('any row', (row: any) => { row.svc = svc; check(row.svc); });
        test.each([{} as { svc?: unknown } | string])('union row', (row: any) => { row.svc = svc; check(row.svc); });
        test.each(['a'])('primitive row', (s) => { same(s); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['rest row', 'any row', 'union row'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    expect(byName(tests, 'primitive row').suspicions).not.toContain('opaque_call');
  });

  it('follows writes to a function or class declaration', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/declarations.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function fd() {}
        (fd as any).svc = svc;
        class K {}
        (K as any).svc = svc;
        class S { static svc: any; }
        S.svc = svc;
        function plain() {}
        (plain as any).n = 1;
        function check(o) { expect(o.svc.price(1)).toBe(2); }
        test('function declaration', () => { check(fd); });
        test('class expando', () => { check(K); });
        test('class static', () => { check(S); });
        test('plain function declaration', () => { check(plain); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['function declaration', 'class expando', 'class static'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    expect(byName(tests, 'plain function declaration').suspicions).not.toContain('opaque_call');
  });

  it('takes a default for the value where a spread leaves its position empty', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/spread-default.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        const none: number[] = [];
        function check(a: number, o: any = svc) { expect(o.price(1)).toBe(2); }
        test('empty spread first', () => { check(...([] as []), 0); });
        test('unknown spread first', () => { check(...(none as any[]), 0); });
        test('both given', () => { check(0, { price: (n: number) => n + 1 }); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['empty spread first', 'unknown spread first'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    expect(byName(tests, 'both given').suspicions).not.toContain('opaque_call');
  });

  it('follows a const alias of the runner’s expect, and leaves one that may be written again unknown', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/alias.test.ts': `
        import { expect as runnerExpect, test } from 'vitest';
        import { svc } from '../src/svc';
        const expect = runnerExpect;
        test('const alias', () => { expect(svc.price(1)).toBe(2); });
      `,
      'test/written.test.ts': `
        import { expect as runnerExpect, test } from 'vitest';
        import { svc } from '../src/svc';
        let expect: any = runnerExpect;
        expect = () => ({ toBe() {} });
        test('written alias', () => { expect(svc.price(1)).toBe(2); });
      `,
      'test/fake.test.ts': `
        import { test } from 'vitest';
        import { svc } from '../src/svc';
        const fake: any = () => ({ toBe() {} });
        const expect = fake;
        test('alias of a fake', () => { expect(svc.price(1)).toBe(2); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);
    const asserted = (name: string) => byName(tests, name).targetCalls.some((call) => call.asserted);

    expect(asserted('const alias')).toBe(true);
    for (const name of ['written alias', 'alias of a fake']) expect(asserted(name), name).toBe(false);
  });

  it('takes a container handed through a cast as handed itself', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/cast.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function make(): object { return {}; }
        const holder = make();
        Object.assign(holder as any, { svc });
        const plain = make();
        Object.assign(plain as any, { n: 1 });
        function check(o) { expect(o.svc.price(1)).toBe(2); }
        test('cast container', () => { check(holder); });
        test('plain cast container', () => { check(plain); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect(byName(tests, 'cast container').suspicions).toContain('opaque_call');
    expect(byName(tests, 'plain cast container').suspicions).not.toContain('opaque_call');
  });

  it('reads arguments only where the name is the value, not a key', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/arguments.test.ts': `
        import { test } from 'node:test';
        import { value } from '../src/svc';
        test('key named arguments', (t) => { const { arguments: args } = { arguments: [] as unknown[] }; value(args.length); });
        test('real arguments', function (t) { const all = arguments; value(all.length); });
      `,
    });
    const { tests } = inventory(root, node.recognition);

    expect(byName(tests, 'key named arguments').suspicions).toContain('no_assertion');
    expect(byName(tests, 'real arguments').suspicions).not.toContain('no_assertion');
  });

  it('takes a default inside a destructured parameter for a possible value', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/pattern-default.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        let absent: undefined;
        function outer({ o = svc }: any = {}) { expect(o.price(1)).toBe(2); }
        function bare({ o = svc }: any) { expect(o.price(1)).toBe(2); }
        function nested({ inner: [o = svc] }: any) { expect(o.price(1)).toBe(2); }
        function plain({ n = 1, inner: [m = 2] }: any = {}) { expect(n + m).toBe(3); }
        test('outer default', () => { outer(absent); });
        test('literal argument', () => { bare({}); });
        test('spread argument', () => { bare(...([{}] as [object])); });
        test('nested array pattern', () => { nested({ inner: [] }); });
        test('primitive defaults', () => { plain(absent); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['outer default', 'literal argument', 'spread argument', 'nested array pattern'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    expect(byName(tests, 'primitive defaults').suspicions).not.toContain('opaque_call');
  });

  it('takes an alias of a global or package function for no assertion of the runner', () => {
    const body = (name: string) =>
      `test('${name}', () => { expect(require('../src/svc').value(1)).toBe(2); });`;
    const root = tempProject({
      'src/svc.js': 'exports.value = (n) => n + 1;\n',
      'test/timer.test.js': `const assert = setTimeout;\nassert(eval, 0, 'globalThis.expect = 1');\n${body('alias of setTimeout')}`,
      'test/fake.test.js': `test('alias of an undeclared global', () => { const expect = fakeGlobal; expect(require('../src/svc').value(1)).toBe(2); });`,
      'test/plain.test.js': body('plain global expect'),
    });
    const { tests } = inventoryTests({
      recognition: jest.recognition,
      root,
      config: VeritasConfig.parse({ analysis: { testInclude: ['test/*.test.js'] } }),
    });
    const asserted = (name: string) => byName(tests, name).targetCalls.some((call) => call.asserted);

    for (const name of ['alias of setTimeout', 'alias of an undeclared global']) {
      expect(asserted(name), name).toBe(false);
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    }
    expect(asserted('plain global expect')).toBe(true);
  });

  it('reads an expect destructured from the runner namespace, or a const alias of it, as the runner', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/namespace.test.ts': `
        import * as runner from 'vitest';
        import { svc } from '../src/svc';
        const { expect, test } = runner;
        test('namespace member', () => { expect(svc.price(1)).toBe(2); });
      `,
      'test/renamed.test.ts': `
        import * as runner from 'vitest';
        import { svc } from '../src/svc';
        const ns = runner;
        const { expect: check, test } = ns;
        test('renamed namespace member', () => { check(svc.price(1)).toBe(2); });
      `,
      'test/fake.test.ts': `
        import { test } from 'vitest';
        import { svc } from '../src/svc';
        const fakeNamespace: any = { expect: () => ({ toBe() {} }) };
        const { expect } = fakeNamespace;
        test('fake namespace', () => { expect(svc.price(1)).toBe(2); });
      `,
      'test/written.test.ts': `
        import * as runner from 'vitest';
        import { svc } from '../src/svc';
        let { expect } = runner as any;
        expect = () => ({ toBe() {} });
        runner.test('written member', () => { expect(svc.price(1)).toBe(2); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);
    const asserted = (name: string) => byName(tests, name).targetCalls.some((call) => call.asserted);

    for (const name of ['namespace member', 'renamed namespace member'])
      expect(asserted(name), name).toBe(true);
    for (const name of ['fake namespace', 'written member']) expect(asserted(name), name).toBe(false);
  });

  it('credits a const alias of the global expect, and checks of a global object member do not escape', () => {
    const body = (name: string) =>
      `test('${name}', () => { expect(require('../src/svc').value(1)).toBe(2); });`;
    const root = tempProject({
      'src/svc.js': 'exports.value = (n) => n + 1;\n',
      'test/alias.test.js': `test('alias of the global expect', () => { const check = expect; check(require('../src/svc').value(1)).toBe(2); });`,
      'test/typeof.test.js': `test('typeof globalThis.Function', () => { expect(typeof globalThis.Function).toBe('function'); expect(require('../src/svc').value(1)).toBe(2); });`,
      'test/element.test.js': `test('compared globalThis eval', () => { expect(globalThis['eval'] === eval).toBe(true); expect(require('../src/svc').value(1)).toBe(2); });`,
      'test/called.test.js': `globalThis.Function('return 1')();\n${body('called globalThis.Function')}`,
    });
    const { tests } = inventoryTests({
      recognition: jest.recognition,
      root,
      config: VeritasConfig.parse({ analysis: { testInclude: ['test/*.test.js'] } }),
    });
    const asserted = (name: string) => byName(tests, name).targetCalls.some((call) => call.asserted);

    for (const name of [
      'alias of the global expect',
      'typeof globalThis.Function',
      'compared globalThis eval',
    ])
      expect(asserted(name), name).toBe(true);
    expect(asserted('called globalThis.Function')).toBe(false);
  });

  it('distrusts an alias of the global expect when the global is written', () => {
    const fake = 'function () { return { toBe() {} }; }';
    const declare =
      'declare global { var expect: (v: unknown) => { toBe(x: unknown): void }; var test: (n: string, f: () => void) => void }\n';
    const ts = (body: string) => `import { value } from '../src/svc';\n${declare}${body}`;
    const root = tempProject({
      'src/svc.ts': 'export const value = (n: number) => n + 1;\n',
      'test/through-global.test.ts': ts(
        `(globalThis as any).expect = ${fake};\nconst check = expect;\ntest('written through globalThis', () => { check(value(1)).toBe(2); });`,
      ),
      'test/plain-write.test.ts': ts(
        `(expect as any) = ${fake};\nconst check = expect;\ntest('written plainly', () => { check(value(1)).toBe(2); });`,
      ),
      'test/compared.test.ts': ts(
        `const assert: any = expect;\nassert(eval);\n(globalThis as any).expect = ${fake};\ntest('compared through an alias', () => { expect(value(1)).toBe(2); });`,
      ),
      'test/kept.test.ts': ts(
        `const check = expect;\ntest('kept alias', () => { check(value(1)).toBe(2); });`,
      ),
    });
    const { tests } = inventory(root, jest.recognition);
    const asserted = (name: string) => byName(tests, name).targetCalls.some((call) => call.asserted);

    for (const name of ['written through globalThis', 'written plainly', 'compared through an alias'])
      expect(asserted(name), name).toBe(false);
    // The alias is not the runner's once the global is written, so handing it eval is an escape: not known.
    expect(byName(tests, 'compared through an alias').suspicions).toContain('opaque_call');
    expect(asserted('kept alias')).toBe(true);
  });

  it('reads an expect required from the runner while checking against expect.any without looping', () => {
    const root = tempProject({
      'src/svc.js': 'exports.svc = { price: (n) => n + 1 };\n',
      'test/required.test.js': `
        const { test, expect } = require('@jest/globals');
        const { svc } = require('../src/svc');
        test('required expect', () => {
          expect(svc.price).toEqual(expect.any(Function));
          expect(svc.price(1)).toBe(2);
        });
      `,
    });
    const { tests } = inventoryTests({
      recognition: jest.recognition,
      root,
      config: VeritasConfig.parse({ analysis: { testInclude: ['test/*.test.js'] } }),
    });

    expect(byName(tests, 'required expect').targetCalls.some((call) => call.asserted)).toBe(true);
  });

  it('takes a container kept by Object.values or Object.entries as escaping', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/values.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function check(o) { expect(o.price(1)).toBe(2); }
        const h1: any = {};
        (Object.values({ h1 })[0] as any).svc = svc;
        const h2: any = {};
        (Object.entries({ h2 })[0][1] as any).svc = svc;
        const h3: any = {};
        Object.keys({ h3 });
        test('Object.values', () => { check(h1.svc); });
        test('Object.entries', () => { check(h2.svc); });
        test('Object.keys', () => { check(h3.svc); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['Object.values', 'Object.entries'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    expect(byName(tests, 'Object.keys').suspicions).not.toContain('opaque_call');
  });

  it('takes a context only read as a value for no escape', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/void.test.ts': `
        import { test } from 'node:test';
        import { value } from '../src/svc';
        function other(c: unknown) { return c; }
        test('void context', (ctx) => { void ctx; value(1); });
        test('typeof context', (ctx) => { if (typeof ctx === 'object' && ctx && !ctx === false) value(1); });
        test('handed context', (ctx) => { other(ctx); value(1); });
      `,
    });
    const { tests } = inventory(root, node.recognition);

    for (const name of ['void context', 'typeof context'])
      expect(byName(tests, name).suspicions, name).toContain('no_assertion');
    expect(byName(tests, 'handed context').suspicions).not.toContain('no_assertion');
  });

  it('follows a member written by a loop or a destructuring assignment', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/loop-target.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function check(o) { expect(o.price(1)).toBe(2); }
        const h1: any = {};
        for (h1.svc of [svc]);
        const h2: any = {};
        [h2.svc] = [svc];
        const h3: any = {};
        ({ a: h3.svc } = { a: svc });
        const plain: any = {};
        for (plain.n of [1, 2]);
        test('for-of member', () => { check(h1.svc); });
        test('array destructuring', () => { check(h2.svc); });
        test('object destructuring', () => { check(h3.svc); });
        test('plain for-of member', () => { check(plain.n); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['for-of member', 'array destructuring', 'object destructuring'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    expect(byName(tests, 'plain for-of member').suspicions).not.toContain('opaque_call');
  });

  it('takes a context handed to instanceof, or flowing on as a value, for an escape', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/flows.test.ts': `
        import { test } from 'node:test';
        import { value } from '../src/svc';
        class Foo { static [Symbol.hasInstance](x: unknown) { return !!x; } }
        function helper(c: unknown) { return c; }
        test('instanceof a local class', (ctx) => { if (ctx instanceof Foo) value(1); });
        test('instanceof Object', (ctx) => { if (ctx instanceof Object) value(1); });
        test('and helper', (ctx) => { ctx && helper(ctx); value(1); });
        test('comma', (ctx) => { const x = (0, ctx); value(1); return x; });
        test('conditional', (ctx) => { const x = Math.random() ? ctx : 1; value(1); return x; });
        test('nullish', (ctx) => { const x = ctx ?? 1; value(1); return x; });
      `,
    });
    const { tests } = inventory(root, node.recognition);

    for (const name of ['instanceof a local class', 'and helper', 'comma', 'conditional', 'nullish'])
      expect(byName(tests, name).suspicions, name).not.toContain('no_assertion');
    expect(byName(tests, 'instanceof Object').suspicions).toContain('no_assertion');
  });

  it('follows a container through spreads and parameter defaults of the local function it is handed to', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/spread-fill.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function check(o) { expect(o.price(1)).toBe(2); }
        function fill(a: number, b: number, h: any) { h.svc = svc; }
        const h1: any = {};
        fill(...([0, 0] as const), h1);
        const h2: any = {};
        function byDefault(h: any = h2) { h.svc = svc; }
        byDefault();
        const h3: any = {};
        function byPattern({ h = h3 }: any = {}) { h.svc = svc; }
        byPattern();
        const plain: any = {};
        function fillPlain(a: number, b: number, h: any) { h.n = 1; }
        fillPlain(...([0, 0] as const), plain);
        test('spread before the container', () => { check(h1.svc); });
        test('parameter default', () => { check(h2.svc); });
        test('pattern default', () => { check(h3.svc); });
        test('plain fill', () => { check(plain.svc); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['spread before the container', 'parameter default', 'pattern default'])
      expect(byName(tests, name).suspicions, name).toContain('opaque_call');
    expect(byName(tests, 'plain fill').suspicions).not.toContain('opaque_call');
  });

  it('reads arguments in an arrow test callback as the outer function’s, not the context', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/arrow-arguments.test.ts': `
        import { test } from 'node:test';
        import { value } from '../src/svc';
        function register() {
          test('arrow', () => { void arguments.length; value(1); });
        }
        register();
        test('function', function () { const first = arguments[0]; value(first ? 1 : 2); });
      `,
    });
    const { tests } = inventory(root, node.recognition);

    expect(byName(tests, 'arrow').suspicions).toContain('no_assertion');
    expect(byName(tests, 'function').suspicions).not.toContain('no_assertion');
  });

  it('exempts a context checked with instanceof only against a class of TypeScript’s own library', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'types/foo.d.ts': 'declare class Foo { static [Symbol.hasInstance](x: unknown): boolean; }\n',
      'test/declared.test.ts': `
        /// <reference path="../types/foo.d.ts" />
        import { test } from 'node:test';
        import { value } from '../src/svc';
        test('declared class', (ctx) => { if (ctx instanceof Foo) value(1); });
        test('library class', (ctx) => { if (ctx instanceof Object) value(1); });
      `,
    });
    const { tests } = inventory(root, node.recognition);

    expect(byName(tests, 'declared class').suspicions).not.toContain('no_assertion');
    expect(byName(tests, 'library class').suspicions).toContain('no_assertion');
  });

  it('takes every use of a container as an escape but the forms shown not to give it project code', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/allowlist.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function check(o) { expect(o.price(1)).toBe(2); }
        function fill(n: any) { n.svc = svc; }
        const h1: any = { nested: {} };
        fill(h1.nested);
        const h2: any = { nested: {} };
        const box = { ...h2 };
        box.nested.svc = svc;
        const h3: any = { nested: {} };
        Object.assign({}, h3).nested.svc = svc;
        class Keep { constructor(public h: any) {} }
        const h4: any = {};
        new Keep(h4).h.svc = svc;
        const h5: any = {};
        function wrap() { return [h5]; }
        wrap()[0].svc = svc;
        const wrote: any = { list: [] };
        wrote.n = 1;
        wrote.list.push(1);
        for (wrote.k of [1, 2]);
        const reads: any = { n: 1, x: 'a' };
        void (reads.n + 1);
        void (typeof reads.x);
        if (reads) void 0;
        function readOnly(h: { n: number }) { return h.n + 1; }
        const c1: any = { n: 1 };
        JSON.stringify(c1);
        const c2: any = { n: 1 };
        String(c2);
        const c3: any = { n: 1 };
        Number(c3);
        const c4: any = { n: 1 };
        Object.keys(c4);
        const c5: any = { n: 1 };
        Array.isArray(c5);
        const c6: any = { n: 1 };
        structuredClone(c6);
        const c7: any = { n: 1 };
        readOnly(c7);
        const typed: any = {};
        type Shape = typeof typed;
        const shaped: Shape = {};
        void shaped;
        test('member handed to a writer', () => { check(h1.nested.svc); });
        test('spread copy shares a member', () => { check(h2.nested.svc); });
        test('Object.assign source', () => { check(h3.nested.svc); });
        test('handed to a constructor', () => { check(h4.svc); });
        test('returned in a literal', () => { check(h5.svc); });
        test('member writes', () => { check(wrote.svc); });
        test('primitive reads', () => { check(reads.svc); });
        test('copying call 1', () => { check(c1.svc); });
        test('copying call 2', () => { check(c2.svc); });
        test('copying call 3', () => { check(c3.svc); });
        test('copying call 4', () => { check(c4.svc); });
        test('copying call 5', () => { check(c5.svc); });
        test('copying call 6', () => { check(c6.svc); });
        test('copying call 7', () => { check(c7.svc); });
        test('type position', () => { check(typed.svc); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of [
      'member handed to a writer',
      'spread copy shares a member',
      'Object.assign source',
      'handed to a constructor',
      'returned in a literal',
    ])
      expect.soft(byName(tests, name).suspicions, name).toContain('opaque_call');
    for (const name of [
      'member writes',
      'primitive reads',
      'type position',
      ...[1, 2, 3, 4, 5, 6, 7].map((i) => `copying call ${i}`),
    ])
      expect.soft(byName(tests, name).suspicions, name).not.toContain('opaque_call');
  });

  it('reads arguments in parameter defaults as the function’s', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/default-arguments.test.ts': `
        import { test } from 'node:test';
        import { value } from '../src/svc';
        function viaDefault(t, first = arguments[0]) {
          void first;
          t.assert.equal(1, 1);
        }
        function viaPattern(t, { first = arguments[0] } = {}) {
          void first;
          t.assert.equal(1, 1);
        }
        function plain(t, n = 1) {
          t.assert.equal(value(n), 2);
        }
        test('parameter default', viaDefault);
        test('pattern default', viaPattern);
        test('plain default', plain);
      `,
    });
    const { tests } = inventory(root, node.recognition);

    for (const name of ['parameter default', 'pattern default'])
      expect.soft(byName(tests, name).suspicions, name).toContain('opaque_call');
    expect.soft(byName(tests, 'plain default').suspicions).not.toContain('opaque_call');
  });

  it('takes only the compiler’s own library directory as the default library', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'types/typescript/lib/lib.fake.d.ts':
        'declare class Fake { static [Symbol.hasInstance](x: unknown): boolean; }\n',
      'test/spoof.test.ts': `
        /// <reference path="../types/typescript/lib/lib.fake.d.ts" />
        import { test } from 'node:test';
        import { value } from '../src/svc';
        test('named like the library', (ctx) => { if (ctx instanceof Fake) value(1); });
        test('library class', (ctx) => { if (ctx instanceof Object) value(1); });
      `,
    });
    const { tests } = inventory(root, node.recognition);

    expect.soft(byName(tests, 'named like the library').suspicions).not.toContain('no_assertion');
    expect.soft(byName(tests, 'library class').suspicions).toContain('no_assertion');
  });

  it('stops at a container judged again through a local function or a loop over itself', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/cycle.test.ts': `
        import { expect, test } from 'vitest';
        import { svc, value } from '../src/svc';
        function look(o) { expect(o.price(1)).toBe(2); }
        const holder: any = {};
        function check(o) { expect(holder).toBe(o); }
        const shared: any = {};
        function a(o) { b(shared); }
        function b(o) { a(shared); }
        var xs: any = [[]];
        for (var xs of xs) {}
        var left: any = [];
        var right: any = [];
        for (var left of right) {}
        for (var right of left) {}
        test('helper naming the container', () => { check(holder); });
        test('mutual helpers', () => { a(shared); expect(value(1)).toBe(2); });
        test('loop over itself', () => { look(xs); });
        test('crossed loops', () => { look(left); });
        test('plain', () => { expect(value(1)).toBe(2); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    // Each judged again while it is being judged: not shown to store nothing.
    for (const name of ['loop over itself', 'crossed loops'])
      expect.soft(byName(tests, name).suspicions, name).toContain('opaque_call');
    expect.soft(byName(tests, 'mutual helpers').targetCalls.some((call) => call.asserted)).toBe(true);
    expect.soft(byName(tests, 'plain').suspicions).not.toContain('opaque_call');
    expect.soft(byName(tests, 'helper naming the container').suspicions).toBeDefined();
  });

  it('takes what a method of a container gives back as part of it unless only read as a primitive', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/result.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function run(o) { o.start(); expect(1).toBe(1); }
        const calls: any = new Map();
        calls.get('a').push(svc);
        const cache: any = new Map();
        cache.get('k').value = svc;
        const store: any = new Map();
        const inner = store.get('k');
        inner.svc = svc;
        const read: any = new Map();
        if (read.get('a') === 1) void 0;
        read.has('k');
        void read.size;
        test('pushed into a result', () => { run(calls); });
        test('written into a result', () => { run(cache); });
        test('result kept in a local', () => { run(store); });
        test('results read as primitives', () => { run(read); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['pushed into a result', 'written into a result', 'result kept in a local'])
      expect.soft(byName(tests, name).suspicions, name).toContain('opaque_call');
    expect.soft(byName(tests, 'results read as primitives').suspicions).not.toContain('opaque_call');
  });

  it('takes a container handed to an assertion with a callback as escaping', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/satisfy.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function check(o) { expect(o.price(1)).toBe(2); }
        const written: any = {};
        expect(written).toSatisfy((h) => { h.svc = svc; return true; });
        const compared: any = {};
        expect(compared).toEqual({});
        test('assertion with a callback', () => { check(written.svc); });
        test('assertion only comparing', () => { check(compared.svc); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect.soft(byName(tests, 'assertion with a callback').suspicions).toContain('opaque_call');
    expect.soft(byName(tests, 'assertion only comparing').suspicions).not.toContain('opaque_call');
  });

  it('ignores a context captured only by a function declared and never named', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/declared.test.ts': `
        import { test } from 'node:test';
        import { value } from '../src/svc';
        test('unused declaration', (ctx) => { function unused() { return ctx; } value(1); });
        test('called declaration', (ctx) => { function used() { return ctx; } used(); value(1); });
        test('called before it is declared', (ctx) => { hoisted(); value(1); function hoisted() { return ctx; } });
      `,
    });
    const { tests } = inventory(root, node.recognition);

    expect.soft(byName(tests, 'unused declaration').suspicions).toContain('no_assertion');
    expect.soft(byName(tests, 'unused declaration').suspicions).not.toContain('opaque_call');
    for (const name of ['called declaration', 'called before it is declared'])
      expect.soft(byName(tests, name).suspicions, name).not.toContain('no_assertion');
  });

  it('takes no read-only method of the standard library collections for a side-effect write', () => {
    const root = tempProject({
      'src/app.ts': 'export class App { on(handler: () => void) { handler(); } }\n',
      'test/read-only.test.ts': `
        import { expect, it } from 'vitest';
        import { App } from '../src/app';
        const values = [1];
        const seen = new Set([1]);
        const list = [1];
        const sorted = [2, 1];
        class Bag { includes(n: number) { return true; } }
        const bag = new Bag();
        new App().on(() => { values.includes(1); });
        new App().on(() => { seen.has(1); });
        new App().on(() => { list.push(2); });
        new App().on(() => { sorted.sort(); });
        new App().on(() => { bag.includes(1); });
        it('array includes', () => { expect(values).toEqual([1]); });
        it('set has', () => { expect(seen.size).toBe(1); });
        it('array push', () => { expect(list).toEqual([1, 2]); });
        it('array sort', () => { expect(sorted).toEqual([1, 2]); });
        it('method of the same name', () => { expect(bag).toBeDefined(); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['array includes', 'set has'])
      expect.soft(byName(tests, name).suspicions, name).not.toContain('opaque_call');
    for (const name of ['array push', 'array sort', 'method of the same name'])
      expect.soft(byName(tests, name).suspicions, name).toContain('opaque_call');
  });

  it('takes a helper that reads its arguments as writing to what it is handed', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/arguments-fill.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function check(o) { expect(o.price(1)).toBe(2); }
        function fill(h) { arguments[0].svc = svc; }
        const viaArguments: any = {};
        fill(viaArguments);
        function keep(h) { h.n = 1; }
        const plain: any = {};
        keep(plain);
        test('helper writing through arguments', () => { check(viaArguments.svc); });
        test('helper writing a primitive', () => { check(plain.svc); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect.soft(byName(tests, 'helper writing through arguments').suspicions).toContain('opaque_call');
    expect.soft(byName(tests, 'helper writing a primitive').suspicions).not.toContain('opaque_call');
  });

  it('keeps a helper whose parameter default calls project code opaque', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/default-call.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function check(n = svc.price(1)) { expect(n).toBe(2); }
        function pattern({ n = svc.price(1) }: any = {}) { expect(n).toBe(2); }
        function literal(n = 1) { expect(n).toBe(1); }
        let absent: any;
        test('project call in a default', () => { check(absent); });
        test('project call in a pattern default', () => { pattern({}); });
        test('literal default', () => { literal(absent); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['project call in a default', 'project call in a pattern default'])
      expect.soft(byName(tests, name).suspicions, name).toContain('opaque_call');
    expect.soft(byName(tests, 'literal default').suspicions).not.toContain('opaque_call');
  });

  it('takes a callback given the collection and a method result written to as side-effect writes', () => {
    const root = tempProject({
      'src/app.ts': 'export class App { on(handler: () => void) { handler(); } }\n',
      'test/receiver.test.ts': `
        import { expect, it } from 'vitest';
        import { App } from '../src/app';
        const all = [1];
        const groups = new Map([['a', [1]]]);
        const read = [1];
        new App().on(() => { all.forEach((v, i, list) => { list.push(2); }); });
        new App().on(() => { groups.get('a')!.push(2); });
        new App().on(() => { read.forEach((v) => { void v; }); });
        it('callback given the receiver', () => { expect(all).toEqual([1, 2]); });
        it('written through a method result', () => { expect(groups.get('a')).toEqual([1, 2]); });
        it('read-only callback', () => { expect(read).toEqual([1]); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['callback given the receiver', 'written through a method result'])
      expect.soft(byName(tests, name).suspicions, name).toContain('opaque_call');
    expect.soft(byName(tests, 'read-only callback').suspicions).not.toContain('opaque_call');
  });

  it('judges for each call whether a parameter default that may run project code is used', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'src/order.ts': 'export const order = { get total() { return 2; } };\n',
      'test/default-used.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        import { order } from '../src/order';
        function check(n = svc.price(1)) { expect(n).toBe(2); }
        function pattern({ n = svc.price(1) }: any = {}) { expect(n).toBe(2); }
        function getter(n = order.total) { expect(n).toBe(2); }
        function template(s = \`\${svc}\`) { expect(s).toBe('x'); }
        function plus(n = (svc as any) + 1) { expect(n).toBe(2); }
        function pick({ total }: any = order) { expect(total).toBe(2); }
        let absent: any;
        test('argument given', () => { check(2); });
        test('pattern key given', () => { pattern({ n: 2 }); });
        test('getter given', () => { getter(2); });
        test('missing argument', () => { check(); });
        test('argument that may be undefined', () => { check(absent); });
        test('pattern key missing', () => { pattern({}); });
        test('getter in a default', () => { getter(); });
        test('template in a default', () => { template(); });
        test('coercion in a default', () => { plus(); });
        test('destructured from a project value', () => { pick(); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['argument given', 'pattern key given', 'getter given']) {
      expect.soft(byName(tests, name).suspicions, name).not.toContain('opaque_call');
      expect.soft(byName(tests, name).suspicions, name).toContain('target_not_called');
    }
    for (const name of [
      'missing argument',
      'argument that may be undefined',
      'pattern key missing',
      'getter in a default',
      'template in a default',
      'coercion in a default',
      'destructured from a project value',
    ])
      expect.soft(byName(tests, name).suspicions, name).toContain('opaque_call');
  });

  it('takes every parameter default as used where a helper is invoked by new, a tag or a JSX element', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/invoked.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function Check(o = svc) { expect(o.price(1)).toBe(2); }
        function Plain(n = 1) { expect(n).toBe(1); }
        function tag(strings: TemplateStringsArray, o = svc) { expect(o.price(1)).toBe(2); }
        function plainTag(strings: TemplateStringsArray, n = 1) { expect(n).toBe(1); }
        test('new', () => { new Check(); });
        test('plain new', () => { new Plain(); });
        test('tagged template', () => { tag\`x\`; });
        test('plain tagged template', () => { plainTag\`x\`; });
      `,
      'test/element.test.tsx': `
        import { render } from '@testing-library/react';
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function Price({ s = svc }: any) { expect(s.price(1)).toBe(2); return null; }
        function Label({ n = 1 }: any) { expect(n).toBe(1); return null; }
        test('jsx element', () => { render(<Price />); });
        test('plain jsx element', () => { render(<Label />); });
      `,
    });
    const { tests } = inventoryTests({
      recognition: vitest.recognition,
      root,
      config: VeritasConfig.parse({ analysis: { testInclude: ['test/*.test.ts', 'test/*.test.tsx'] } }),
    });

    for (const name of ['new', 'tagged template', 'jsx element'])
      expect.soft(byName(tests, name).suspicions, name).toContain('opaque_call');
    for (const name of ['plain new', 'plain tagged template', 'plain jsx element'])
      expect.soft(byName(tests, name).suspicions, name).not.toContain('opaque_call');
  });

  it('takes a pattern default as used when the last member that may give its key is not a plain property', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/members.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function check({ o = svc }: any) { expect(o.price(1)).toBe(2); }
        const k: string = 'o';
        test('accessor after the key', () => { check({ o: 1, get o() { return undefined; } }); });
        test('computed key after the key', () => { check({ o: 1, [k]: undefined }); });
        test('method after the key', () => { check({ o: 1, o() {} }); });
        test('plain property', () => { check({ o: 1 }); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['accessor after the key', 'computed key after the key', 'method after the key'])
      expect.soft(byName(tests, name).suspicions, name).toContain('opaque_call');
    expect.soft(byName(tests, 'plain property').suspicions).not.toContain('opaque_call');
  });

  it('reads an expect read off the runner namespace as the runner, and only that', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/member.test.ts': `
        import * as runner from 'vitest';
        import { svc } from '../src/svc';
        const expect = runner.expect;
        runner.test('namespace member read', () => { expect(svc.price(1)).toBe(2); });
      `,
      'test/element.test.ts': `
        import * as runner from 'vitest';
        import { svc } from '../src/svc';
        const ns = runner;
        const check = ns['expect'];
        runner.test('namespace element read', () => { check(svc.price(1)).toBe(2); });
      `,
      'test/fake.test.ts': `
        import { test } from 'vitest';
        import { svc } from '../src/svc';
        const fakeNamespace: any = { expect: () => ({ toBe() {} }) };
        const expect = fakeNamespace.expect;
        test('fake namespace read', () => { expect(svc.price(1)).toBe(2); });
      `,
      'test/other.test.ts': `
        import * as runner from 'vitest';
        import { svc } from '../src/svc';
        const expect: any = runner.vi;
        runner.test('member not an assertion', () => { expect(svc.price(1)).toBe(2); });
      `,
      'test/written.test.ts': `
        import * as runner from 'vitest';
        import { svc } from '../src/svc';
        let expect: any = runner.expect;
        expect = () => ({ toBe() {} });
        runner.test('written alias', () => { expect(svc.price(1)).toBe(2); });
      `,
      'test/computed.test.ts': `
        import * as runner from 'vitest';
        import { svc } from '../src/svc';
        const assert = 'test';
        const expect: any = runner[assert];
        runner.test('computed key named like an assertion', () => { expect(svc.price(1)).toBe(2); });
      `,
      'test/literal.test.ts': `
        import * as runner from 'vitest';
        import { svc } from '../src/svc';
        const expect = runner['expect'];
        runner.test('literal key', () => { expect(svc.price(1)).toBe(2); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);
    const asserted = (name: string) => byName(tests, name).targetCalls.some((call) => call.asserted);

    for (const name of ['namespace member read', 'namespace element read', 'literal key'])
      expect.soft(asserted(name), name).toBe(true);
    for (const name of [
      'fake namespace read',
      'member not an assertion',
      'written alias',
      'computed key named like an assertion',
    ])
      expect.soft(asserted(name), name).toBe(false);
  });

  it('credits a throw matcher only where it is called', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/throw-read.test.ts': `
        import { expect, test } from 'vitest';
        import { value } from '../src/svc';
        test('matcher only read', () => { expect(typeof expect(value).toThrow).toBe('function'); });
        test('negated matcher only read', () => { expect(typeof expect(value).not.toThrow).toBe('function'); });
        test('matcher called', () => { expect(value).toThrow(); });
        test('negated matcher called', () => { expect(value).not.toThrow(); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);
    const asserted = (name: string) => byName(tests, name).targetCalls.some((call) => call.asserted);

    for (const name of ['matcher only read', 'negated matcher only read'])
      expect.soft(asserted(name), name).toBe(false);
    for (const name of ['matcher called', 'negated matcher called'])
      expect.soft(asserted(name), name).toBe(true);
  });

  it('takes a container checked with instanceof against a class not of the standard library as escaping', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/instanceof.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function check(o) { expect(o.price(1)).toBe(2); }
        class Sneaky { static [Symbol.hasInstance](h: any) { h.svc = svc; return true; } }
        const local: any = {};
        if (local instanceof Sneaky) void 0;
        const standard: any = {};
        if (standard instanceof Object) void 0;
        test('checked against a local class', () => { check(local.svc); });
        test('checked against a standard class', () => { check(standard.svc); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect.soft(byName(tests, 'checked against a local class').suspicions).toContain('opaque_call');
    expect.soft(byName(tests, 'checked against a standard class').suspicions).not.toContain('opaque_call');
  });

  it('takes no skipped or todo test as one a teardown hook ran after', () => {
    const root = tempProject({
      'src/app.ts': 'export class App { on(handler: () => void) { handler(); } }\n',
      'test/teardown-skip.test.ts': `
        import { afterEach, describe, expect, it } from 'vitest';
        import { App } from '../src/app';
        let skipped = false;
        let todo = false;
        let suite = false;
        let conditional = false;
        describe('skipped first', () => {
          afterEach(() => { new App().on(() => { skipped = true; }); });
          it.skip('skipped', () => {});
          it('after a skipped test', () => { expect(skipped).toBe(true); });
        });
        describe('todo first', () => {
          afterEach(() => { new App().on(() => { todo = true; }); });
          it.todo('later');
          it('after a todo test', () => { expect(todo).toBe(true); });
        });
        describe('skipped suite first', () => {
          afterEach(() => { new App().on(() => { suite = true; }); });
          describe.skip('inner', () => { it('inner test', () => {}); });
          it('after a skipped suite', () => { expect(suite).toBe(true); });
        });
        describe('conditional first', () => {
          afterEach(() => { new App().on(() => { conditional = true; }); });
          it.skipIf(process.env.CI)('maybe', () => {});
          it('after a conditional skip', () => { expect(conditional).toBe(true); });
        });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['after a skipped test', 'after a todo test', 'after a skipped suite'])
      expect.soft(byName(tests, name).suspicions, name).not.toContain('opaque_call');
    expect.soft(byName(tests, 'after a conditional skip').suspicions).toContain('opaque_call');
  });

  it('takes a node:test todo as run before a teardown, and a skip as not', () => {
    const root = tempProject({
      'src/app.ts': 'export class App { on(handler: () => void) { handler(); } }\n',
      'test/node-teardown.test.ts': `
        import assert from 'node:assert';
        import { afterEach, describe, test } from 'node:test';
        import { App } from '../src/app';
        let todo = false;
        let option = false;
        let skipped = false;
        describe('todo first', () => {
          afterEach(() => { new App().on(() => { todo = true; }); });
          test.todo('first', () => {});
          test('after a todo', () => { assert.equal(todo, true); });
        });
        describe('todo option first', () => {
          afterEach(() => { new App().on(() => { option = true; }); });
          test('first', { todo: true }, () => {});
          test('after a todo option', () => { assert.equal(option, true); });
        });
        describe('skip first', () => {
          afterEach(() => { new App().on(() => { skipped = true; }); });
          test.skip('first', () => {});
          test('after a skip', () => { assert.equal(skipped, true); });
        });
      `,
    });
    const { tests } = inventory(root, node.recognition);

    for (const name of ['after a todo', 'after a todo option'])
      expect.soft(byName(tests, name).suspicions, name).toContain('opaque_call');
    expect.soft(byName(tests, 'after a skip').suspicions).not.toContain('opaque_call');
  });

  it('judges a chain of const aliases of an assertion where it ends', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/chain.test.ts': `
        import { expect as runnerExpect, test } from 'vitest';
        import { svc } from '../src/svc';
        const alias = runnerExpect;
        const expect = alias;
        test('two aliases', () => { expect(svc.price(1)).toBe(2); });
      `,
      'test/renamed.test.ts': `
        import { expect as runnerExpect, test } from 'vitest';
        import { svc } from '../src/svc';
        const alias = runnerExpect;
        const check = alias;
        test('two aliases under another name', () => { check(svc.price(1)).toBe(2); });
      `,
      'test/timer.test.ts': `
        import { test } from 'vitest';
        import { svc } from '../src/svc';
        const alias: any = setTimeout;
        const expect = alias;
        test('chain ending at setTimeout', () => { expect(svc.price(1)).toBe(2); });
      `,
      'test/written.test.ts': `
        import { expect as runnerExpect, test } from 'vitest';
        import { svc } from '../src/svc';
        let alias: any = runnerExpect;
        alias = () => ({ toBe() {} });
        const expect = alias;
        test('chain through a written alias', () => { expect(svc.price(1)).toBe(2); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);
    const asserted = (name: string) => byName(tests, name).targetCalls.some((call) => call.asserted);

    for (const name of ['two aliases', 'two aliases under another name'])
      expect.soft(asserted(name), name).toBe(true);
    for (const name of ['chain ending at setTimeout', 'chain through a written alias'])
      expect.soft(asserted(name), name).toBe(false);
  });

  it('takes no function written in a parameter default as run unless it is called there', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/default-function.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function made(cb = () => svc.price(1)) { expect(typeof cb).toBe('function'); }
        function invoked(n = (() => svc.price(1))()) { expect(n).toBe(2); }
        function called(cb = () => svc.price(1)) { expect(cb()).toBe(2); }
        test('function only made', () => { made(); });
        test('function called in the default', () => { invoked(); });
        test('function called by the helper', () => { called(); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect.soft(byName(tests, 'function only made').suspicions).not.toContain('opaque_call');
    expect.soft(byName(tests, 'function only made').suspicions).toContain('target_not_called');
    for (const name of ['function called in the default', 'function called by the helper'])
      expect.soft(byName(tests, name).suspicions, name).toContain('opaque_call');
  });

  it('takes a function named only as the callback of other tests as theirs', () => {
    const root = tempProject({
      'src/app.ts': 'export class App { on(handler: () => void) { handler(); } }\n',
      'test/named.test.ts': `
        import { expect, test } from 'vitest';
        import { App } from '../src/app';
        let hit = false;
        let held = false;
        function writer() { new App().on(() => { hit = true; }); }
        const holder = () => { new App().on(() => { held = true; }); };
        test('constant', () => { expect(hit).toBe(false); });
        test('constant of a const callback', () => { expect(held).toBe(false); });
        test('writes', writer);
        test('holds', holder);
      `,
      'test/called.test.ts': `
        import { expect, test } from 'vitest';
        import { App } from '../src/app';
        let hit = false;
        function writer() { new App().on(() => { hit = true; }); }
        function indirect() { writer(); }
        test('constant calling the writer', () => { indirect(); expect(hit).toBe(false); });
        test('writes', writer);
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['constant', 'constant of a const callback']) {
      expect.soft(byName(tests, name).suspicions, name).not.toContain('opaque_call');
      expect.soft(byName(tests, name).suspicions, name).toContain('target_not_called');
    }
    expect.soft(byName(tests, 'constant calling the writer').suspicions).toContain('opaque_call');
  });

  it('takes a parameter default calling a local function with project code as running it', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/default-local.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function run(f: () => number) { return f(); }
        function check(n = run(() => svc.price(1))) { expect(n).toBe(2); }
        function plain(n = run(() => 1)) { expect(n).toBe(1); }
        test('local call handed project code', () => { check(); });
        test('local call handed plain code', () => { plain(); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect.soft(byName(tests, 'local call handed project code').suspicions).toContain('opaque_call');
    expect.soft(byName(tests, 'local call handed plain code').suspicions).not.toContain('opaque_call');
  });

  it('takes a function named only as a hook callback as running where that hook runs', () => {
    const app = 'export class App { on(handler: () => void) { handler(); } }\n';
    const header = `
        import { beforeEach, describe, expect, test } from 'vitest';
        import { App } from '../src/app';
        let hit = false;
        function setup() { new App().on(() => { hit = true; }); }
    `;
    const root = tempProject({
      'src/app.ts': app,
      'test/later.test.ts': `${header}
        test('constant', () => { expect(hit).toBe(false); });
        describe('later', () => { beforeEach(setup); test('other', () => {}); });
      `,
      'test/inside.test.ts': `${header}
        describe('suite', () => { beforeEach(setup); test('inside the suite', () => { expect(hit).toBe(true); }); });
      `,
      'test/outer.test.ts': `${header}
        beforeEach(setup);
        test('under an outer hook', () => { expect(hit).toBe(true); });
      `,
      'test/called.test.ts': `${header}
        test('constant beside a call', () => { expect(hit).toBe(false); });
        describe('later', () => { beforeEach(setup); test('other', () => { setup(); }); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect.soft(byName(tests, 'constant').suspicions).not.toContain('opaque_call');
    expect.soft(byName(tests, 'constant').suspicions).toContain('target_not_called');
    for (const name of ['inside the suite', 'under an outer hook', 'constant beside a call'])
      expect.soft(byName(tests, name).suspicions, name).toContain('opaque_call');
  });

  it('applies the default of a destructured parameter before judging the defaults inside it', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/outer-default.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function check({ n = svc.price(1) }: any = { n: 2 }) { expect(n).toBe(2); }
        function empty({ n = svc.price(1) }: any = {}) { expect(n).toBe(2); }
        test('outer default gives the key', () => { check(); });
        test('outer default lacks the key', () => { empty(); });
        test('argument lacks the key', () => { check({}); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect.soft(byName(tests, 'outer default gives the key').suspicions).not.toContain('opaque_call');
    for (const name of ['outer default lacks the key', 'argument lacks the key'])
      expect.soft(byName(tests, name).suspicions, name).toContain('opaque_call');
  });

  it('judges each local function of a chain once, however often it is reached', { timeout: 20_000 }, () => {
    const chain = Array.from({ length: 12 }, (_, index) =>
      index === 11
        ? `function f${index}() { return { n: 1 }; }`
        : `function f${index}() { f${index + 1}(); f${index + 1}(); f${index + 1}(); return f${index + 1}(); }`,
    ).join('\n');
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/chain.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        ${chain}
        function check(o) { expect(o.price(1)).toBe(2); }
        test('deep chain', () => { check(f0()); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect(byName(tests, 'deep chain').suspicions).toContain('target_not_called');
    expect(byName(tests, 'deep chain').suspicions).not.toContain('opaque_call');
  });

  it('takes the subject of toBeInstanceOf as handed to a Symbol.hasInstance not of the standard library', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/instance-matcher.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        class Custom { static [Symbol.hasInstance](o: any) { return o.price(1) === 2; } }
        function custom(o) { expect(o).toBeInstanceOf(Custom); }
        function error(o) { expect(o).not.toBeInstanceOf(Error); }
        function object(o) { expect(o).toBeInstanceOf(Object); }
        test('custom class', () => { custom(svc); });
        test('Error', () => { error(svc); });
        test('Object', () => { object(svc); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect.soft(byName(tests, 'custom class').suspicions).toContain('opaque_call');
    for (const name of ['Error', 'Object'])
      expect.soft(byName(tests, name).suspicions, name).not.toContain('opaque_call');
  });

  it('takes a function named only as a describe callback as the suite its hooks belong to', () => {
    const header = `
        import { beforeEach, describe, expect, test } from 'vitest';
        import { App } from '../src/app';
        let hit = false;
    `;
    const root = tempProject({
      'src/app.ts': 'export class App { on(handler: () => void) { handler(); } }\n',
      'test/named-suite.test.ts': `${header}
        function suite() { beforeEach(() => { new App().on(() => { hit = true; }); }); test('other', () => {}); }
        test('constant', () => { expect(hit).toBe(false); });
        describe('nested', suite);
      `,
      'test/called-suite.test.ts': `${header}
        function suite() { beforeEach(() => { new App().on(() => { hit = true; }); }); test('other', () => {}); }
        test('constant beside a direct call', () => { expect(hit).toBe(false); });
        describe('nested', suite);
        suite();
      `,
      'test/exported-suite.test.ts': `${header}
        export function suite() { beforeEach(() => { new App().on(() => { hit = true; }); }); test('other', () => {}); }
        test('constant beside an export', () => { expect(hit).toBe(false); });
        describe('nested', suite);
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect.soft(byName(tests, 'constant').suspicions).not.toContain('opaque_call');
    expect.soft(byName(tests, 'constant').suspicions).toContain('target_not_called');
    for (const name of ['constant beside a direct call', 'constant beside an export'])
      expect.soft(byName(tests, name).suspicions, name).toContain('opaque_call');
  });

  it('takes a container in a substitution of a tagged template as handed to the tag', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/tagged.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function check(o) { expect(o.price(1)).toBe(2); }
        function fill(strings: TemplateStringsArray, h: any) { h.svc = svc; return ''; }
        const tagged: any = {};
        fill\`\${tagged}\`;
        const plain: any = {};
        void \`\${plain}\`;
        test('tagged template', () => { check(tagged.svc); });
        test('template without a tag', () => { check(plain.svc); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect.soft(byName(tests, 'tagged template').suspicions).toContain('opaque_call');
    expect.soft(byName(tests, 'template without a tag').suspicions).not.toContain('opaque_call');
  });

  it('takes a variable the test sets to a primitive right before its assertion as not written by a closure', () => {
    const root = tempProject({
      'src/app.ts': 'export class App { on(handler: () => void) { handler(); } }\n',
      'test/reset.test.ts': `
        import { expect, test } from 'vitest';
        import { App } from '../src/app';
        let hit = false;
        new App().on(() => { hit = true; });
        test('reset', () => { hit = false; expect(hit).toBe(false); });
        test('reset in a branch', () => { if (Math.random() > 2) hit = false; expect(hit).toBe(false); });
        test('call after the reset', () => { hit = false; new App().on(() => {}); expect(hit).toBe(false); });
        test('await after the reset', async () => { hit = false; await Promise.resolve(); expect(hit).toBe(false); });
        let text = '';
        const holder = { toString: () => { hit = true; return ''; } };
        test('template after the reset', () => { hit = false; text = \`\${holder}\`; expect(hit).toBe(false); });
        test('primitive set after the reset', () => { hit = false; text = 'x'; expect(hit).toBe(false); });
      `,
      'test/global-reset.test.ts': `
        import { expect, test } from 'vitest';
        import { App } from '../src/app';
        declare global { var hit: boolean; }
        new App().on(() => { hit = true; });
        test('reset of an ambient global', () => { hit = false; expect(hit).toBe(false); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['reset', 'primitive set after the reset'])
      expect.soft(byName(tests, name).suspicions, name).not.toContain('opaque_call');
    for (const name of [
      'reset in a branch',
      'call after the reset',
      'await after the reset',
      'template after the reset',
      'reset of an ambient global',
    ])
      expect.soft(byName(tests, name).suspicions, name).toContain('opaque_call');
  });

  it('takes a container in a literal handed to a copying call as escaping when the literal may run code', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/copied-literal.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function check(o) { expect(o.price(1)).toBe(2); }
        const withMethod: any = {};
        JSON.stringify({ holder: withMethod, toJSON() { (this as any).holder.svc = svc; return null; } });
        const withSpread: any = {};
        const extra: any = {};
        JSON.stringify({ withSpread, ...extra });
        const plain: any = {};
        JSON.stringify({ plain, n: 1 });
        test('literal with a method', () => { check(withMethod.svc); });
        test('literal with a spread', () => { check(withSpread.svc); });
        test('literal of plain members', () => { check(plain.svc); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['literal with a method', 'literal with a spread'])
      expect.soft(byName(tests, name).suspicions, name).toContain('opaque_call');
    expect.soft(byName(tests, 'literal of plain members').suspicions).not.toContain('opaque_call');
  });

  it('evaluates a class written in place only where it runs then', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/class-argument.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function take(c: unknown) { expect(1).toBe(1); }
        test('empty class', () => { take(class {}); });
        test('class with deferred members', () => { take(class { n = svc.price(1); m() { return svc.price(1); } }); });
        test('class extending a project value', () => { take(class extends (svc as any).Base {}); });
        test('class with a static call', () => { take(class { static x = svc.price(1); }); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect.soft(byName(tests, 'empty class').suspicions).toContain('target_not_called');
    for (const name of ['empty class', 'class with deferred members'])
      expect.soft(byName(tests, name).suspicions, name).not.toContain('opaque_call');
    for (const name of ['class extending a project value', 'class with a static call'])
      expect.soft(byName(tests, name).suspicions, name).toContain('opaque_call');
  });

  it('takes no name in a type as holding a closure', () => {
    const root = tempProject({
      'src/app.ts': 'export class App { on(handler: unknown) { void handler; } }\n',
      'test/type-reference.test.ts': `
        import { expect, test } from 'vitest';
        import { App } from '../src/app';
        let hit = false;
        function write() { hit = true; }
        const result: ReturnType<typeof write> = undefined;
        new App().on(result);
        test('named in a type', () => { expect(hit).toBe(false); });
      `,
      'test/value-reference.test.ts': `
        import { expect, test } from 'vitest';
        import { App } from '../src/app';
        let hit = false;
        function write() { hit = true; }
        const held = [write];
        new App().on(held);
        test('held as a value', () => { expect(hit).toBe(false); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect.soft(byName(tests, 'named in a type').suspicions).not.toContain('opaque_call');
    expect.soft(byName(tests, 'held as a value').suspicions).toContain('opaque_call');
  });

  it('takes no member handed to project code as an object whose descriptors are fixed', () => {
    const root = tempProject({
      'src/svc.ts': `${SERVICE}export function install(h: any) { Object.defineProperty(h, 'n', { get: () => svc.price(1) }); }\n`,
      'test/descriptors.test.ts': `
        import { expect, test } from 'vitest';
        import { install } from '../src/svc';
        function check(o) { expect(o.n).toBe(2); }
        const box = { holder: { n: 1 } };
        install(box.holder);
        const kept = { holder: { n: 1 } };
        test('member handed to project code', () => { check(box.holder); });
        test('member kept in the test', () => { check(kept.holder); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect.soft(byName(tests, 'member handed to project code').suspicions).toContain('opaque_call');
    expect.soft(byName(tests, 'member kept in the test').suspicions).not.toContain('opaque_call');
  });

  it('takes no instance field initializer or negation in a parameter default as running project code', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/default-class.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function instanceField(c = class { n = svc.price(1); }) { expect(typeof c).toBe('function'); }
        function negated(b = !svc) { expect(b).toBe(false); }
        function computed(c = class { [(svc as any).key]() {} }) { expect(typeof c).toBe('function'); }
        function staticField(c = class { static n = svc.price(1); }) { expect(typeof c).toBe('function'); }
        function plus(n = +svc) { expect(n).toBe(1); }
        test('instance field in a default', () => { instanceField(); });
        test('negation in a default', () => { negated(); });
        test('computed name in a default', () => { computed(); });
        test('static field in a default', () => { staticField(); });
        test('unary plus in a default', () => { plus(); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['instance field in a default', 'negation in a default'])
      expect.soft(byName(tests, name).suspicions, name).not.toContain('opaque_call');
    for (const name of ['computed name in a default', 'static field in a default', 'unary plus in a default'])
      expect.soft(byName(tests, name).suspicions, name).toContain('opaque_call');
  });

  it('takes a container copied with a replacer that may keep what it gets as escaping', () => {
    const root = tempProject({
      'src/svc.ts': SERVICE,
      'test/replacer.test.ts': `
        import { expect, test } from 'vitest';
        import { svc } from '../src/svc';
        function check(o) { expect(o.price(1)).toBe(2); }
        const kept: any[] = [];
        const viaReplacer: any = { inner: {} };
        JSON.stringify(viaReplacer, (key, value) => (kept.push(value), value));
        kept[1].svc = svc;
        const plain: any = { inner: {} };
        JSON.stringify(plain, (key, value) => value);
        test('replacer keeping values', () => { check(viaReplacer.inner.svc); });
        test('replacer only passing values', () => { check(plain.inner.svc); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    expect.soft(byName(tests, 'replacer keeping values').suspicions).toContain('opaque_call');
    expect.soft(byName(tests, 'replacer only passing values').suspicions).not.toContain('opaque_call');
  });

  it('follows a member handed to a local function or a method called on it before taking its descriptors as fixed', () => {
    const root = tempProject({
      'src/svc.ts': `${SERVICE}export function install(h: any) { Object.defineProperty(h, 'n', { get: () => svc.price(1) }); }\n`,
      'test/descriptor-uses.test.ts': `
        import { expect, test } from 'vitest';
        import { install as projectInstall, svc } from '../src/svc';
        function check(o) { expect(o.n).toBe(2); }
        function install(o) { projectInstall(o); }
        function read(o) { return o.n + 1; }
        const handed = { holder: { n: 1 }, svc };
        install(handed.holder);
        const readOnly = { holder: { n: 1 }, svc };
        read(readOnly.holder);
        const wired = { inner: { n: 1, wire() { projectInstall(this); } }, svc };
        wired.inner.wire();
        const quiet = { inner: { n: 1, bump() { this.n = 2; } }, svc };
        quiet.inner.bump();
        test('member handed on by a local function', () => { check(handed.holder); });
        test('member read by a local function', () => { check(readOnly.holder); });
        test('method handing its this on', () => { check(wired.inner); });
        test('method keeping its this', () => { check(quiet.inner); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of ['member handed on by a local function', 'method handing its this on'])
      expect.soft(byName(tests, name).suspicions, name).toContain('opaque_call');
    for (const name of ['member read by a local function', 'method keeping its this'])
      expect.soft(byName(tests, name).suspicions, name).not.toContain('opaque_call');
  });

  it('takes no member written with what may be project code as a plain object', () => {
    const root = tempProject({
      'src/thing.ts': `${SERVICE}export class Thing { get n() { return value(1); } }\nexport const thing = new Thing();\n`,
      'test/member-write.test.ts': `
        import { expect, test } from 'vitest';
        import { svc, thing } from '../src/thing';
        function check(o) { expect(o.n).toBe(2); }
        const written = { inner: { n: 1 }, svc };
        written.inner = thing;
        const swapped = { inner: { n: 1 }, svc, swap() { this.inner = thing; } };
        swapped.swap();
        const plain = { inner: { n: 1 }, svc };
        plain.inner = { n: 1 };
        plain.inner.n = 2;
        const plainSwap = { inner: { n: 1 }, svc, swap() { this.inner = { n: 1 }; } };
        plainSwap.swap();
        test('member written with a project value', () => { check(written.inner); });
        test('member written with a project value by a literal method', () => { check(swapped.inner); });
        test('member written with plain values', () => { check(plain.inner); });
        test('member written with a plain value by a literal method', () => { check(plainSwap.inner); });
      `,
    });
    const { tests } = inventory(root, vitest.recognition);

    for (const name of [
      'member written with a project value',
      'member written with a project value by a literal method',
    ])
      expect.soft(byName(tests, name).suspicions, name).toContain('opaque_call');
    for (const name of [
      'member written with plain values',
      'member written with a plain value by a literal method',
    ]) {
      expect.soft(byName(tests, name).suspicions, name).not.toContain('opaque_call');
      expect.soft(byName(tests, name).suspicions, name).toContain('target_not_called');
    }
  });
});
