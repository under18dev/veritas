import { readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import {
  logEvent,
  type MockCallRole,
  resolveInsideRoot,
  sha256,
  stableId,
  symbolId,
  TestCase,
  type TestCase as TestCaseType,
  TestPropertyEdge,
  type TestPropertyEdge as TestPropertyEdgeType,
  type TestRunnerRecognition,
  toPosixRelative,
  type VeritasConfig,
} from '@under18dev/veritas-core';
import ts from 'typescript';
import { z } from 'zod';

export const TestInventory = z.object({
  tests: z.array(TestCase),
  edges: z.array(TestPropertyEdge),
  files: z.array(
    z.object({
      path: z.string(),
      hash: z.string(),
      /** Files inside the root the test file imports, directly or through other local files (POSIX, sorted). */
      dependencies: z.array(z.string()).default([]),
      /**
       * The file or a local file it imports runs code static analysis cannot follow (a child process, a
       * dynamic import) or imports a relative module that does not resolve, anywhere, recognized test or not.
       */
      unseenReach: z.boolean().default(false),
      /**
       * Why the file may run tests under names static analysis did not read, beyond what `TestCase.inexactName`
       * says of the tests recorded in it. Absent when the file is closed: everything it runs while the runner collects
       * its tests (its top level and its `describe` callbacks) is an import that binds names, a declaration, a
       * constant with no call in its value, or a call of the runner's API.
       * `open_collection`: it runs something else there (a call such as a shared suite's `runTests()`, `new`,
       * `await`, a side-effect or dynamic import, a statement such as `if` or `for`), which may register tests.
       * `imported_registrations`: a local file it imports registers tests (calls `it`, `test` or `describe`), which
       * the runner reports under this file.
       * `imported_open_module`: a local file it imports loads a package and runs something other than declarations
       * and the runner's API when it loads (a call such as a package's shared suite), or reaches code by a computed
       * name (`eval`, `globalThis[key]`), which may register tests under this file.
       */
      inexactNames: z.enum(['open_collection', 'imported_registrations', 'imported_open_module']).optional(),
      /**
       * The file uses the project's test runner, itself or through a local module it loads (a shared suite it
       * calls): it imports or requires one of the runner's modules (not only re-exports it, not only its types), or
       * calls a name of the runner's API (its globals, or a name a local module hands out). False for a helper that
       * only re-exports the runner (`export { test } from 'node:test'`) or never touches it, and only when that is
       * shown: a file that loads code at run time (a dynamic `import()` of a package or a name, `require` of a name,
       * `createRequire`, `eval`) or reaches code static analysis does not follow may use it, while a local module
       * imported on demand (`await import('./suite.mjs')`) is followed. Absent in inventories written before it was
       * recorded, which is read as true.
       */
      usesRunner: z.boolean().optional(),
      /**
       * The API of another test runner the file uses (`bun:test`, `Deno.test`), which the project's runner does not
       * run; absent when it uses none.
       */
      foreignRunner: z.string().optional(),
      /**
       * A package the file calls into at its top level (`import { suite } from 'some-lib'; suite()`), other than the
       * runner's own and packages that only assert or mock: it may register tests through it. Absent when it calls
       * none.
       */
      packageCall: z.string().optional(),
      /** The local module (POSIX, from the root) that makes `packageCall`, when the file reaches it through its imports. */
      packageCallVia: z.string().optional(),
      /**
       * The file may run code while it loads that could register tests, itself or through a local module it loads: false
       * only when every statement of each of those modules is known to run none (imports and exports of modules that
       * pass the package rule, declarations of functions, types, inert classes and enums, variables initialised with
       * inert expressions, CommonJS exports of inert values, the runner's hooks and mock configuration). A package
       * loaded for its side effects, re-exported whole or imported dynamically always counts; for a file of the
       * runner's own test file pattern (`*.test.*`) a package imported by name does too. A local module that does not
       * resolve counts. A test file with no recorded test is left out of the unread files only when this is false.
       * Absent in inventories written before it was recorded.
       */
      loadsCode: z.boolean().optional(),
    }),
  ),
  diagnostics: z.array(z.object({ file: z.string(), message: z.string() })),
});
export type TestInventory = z.infer<typeof TestInventory>;

/** The test runner's API names (`TestRunnerRecognition`), as sets for lookups. */
interface RunnerApi {
  modules: Set<string>;
  /** Declaration files of the runner's API below `node_modules` (POSIX), besides the runners' own packages. */
  declarationFiles: string[];
  tests: Set<string>;
  suites: Set<string>;
  modifiers: Set<string>;
  shorthands: Map<string, TestCaseType['modifiers'][number]>;
  expectedFailure: Set<string>;
  registrationFactories: Set<string>;
  tableFactories: Set<string>;
  testOptions: boolean;
  /** A chained modifier holds whatever the options object says (Node). */
  chainedModifiersWin: boolean;
  /** A registration without a title takes its function's name (Node). */
  functionTitles: boolean;
  /** The runner hands its callbacks a test context (see `TestRunnerRecognition.testContext`). */
  testContext: boolean;
  /** An option is set by any value but `false` and `undefined` (Node). */
  optionsSetUnlessFalse: boolean;
  /** A todo test or suite still runs (Node). */
  todoRuns: boolean;
  /** The export a default import of the runner's module stands for (`import test from 'node:test'`), if any. */
  defaultExport: string | undefined;
  beforeEach: Set<string>;
  /** Hooks that run after each test (`afterEach`). */
  afterEach: Set<string>;
  /** Hooks that run before a test: `beforeEach` and `beforeAll`. */
  setup: Set<string>;
  hooks: Set<string>;
  runtimeExports: Set<string>;
  expect: Set<string>;
  typeLevel: Set<string>;
  assertObjects: Set<string>;
  assertionCounts: Set<string>;
  /** Modules every value export of which asserts (`node:assert`). */
  assertModules: Set<string>;
  mockObjects: Set<string>;
  mockCalls: Map<string, MockCallRole>;
  configureMethod: RegExp;
  /** The test context member holding the mock API (Node's `t.mock`), if any. */
  mockContextMember: string | undefined;
  /** The member of a mock holding its configuration methods (Node's `spy.mock`), if any. */
  mockController: string | undefined;
}

function runnerApi(recognition: TestRunnerRecognition): RunnerApi {
  const { hooks } = recognition;

  return {
    modules: new Set(recognition.modules),
    declarationFiles: [...(recognition.declarationFiles ?? [])],
    tests: new Set(recognition.tests),
    suites: new Set(recognition.suites),
    modifiers: new Set(recognition.modifiers),
    shorthands: new Map(Object.entries(recognition.shorthands)),
    expectedFailure: new Set(recognition.expectedFailure),
    registrationFactories: new Set(recognition.registrationFactories),
    tableFactories: new Set(recognition.tableFactories),
    testOptions: recognition.testOptions === true,
    chainedModifiersWin: recognition.chainedModifiersWin === true,
    functionTitles: recognition.functionTitles === true,
    todoRuns: recognition.todoRuns === true,
    testContext: recognition.testContext === true,
    optionsSetUnlessFalse: recognition.optionsSetUnlessFalse === true,
    defaultExport: recognition.defaultExport,
    beforeEach: new Set(hooks.beforeEach),
    afterEach: new Set(hooks.afterEach),
    setup: new Set([...hooks.beforeEach, ...hooks.beforeAll]),
    hooks: new Set([...hooks.beforeEach, ...hooks.beforeAll, ...hooks.afterEach, ...hooks.afterAll]),
    runtimeExports: new Set(recognition.runtimeExports),
    expect: new Set(recognition.assertions.expect),
    typeLevel: new Set(recognition.assertions.typeLevel),
    assertObjects: new Set(recognition.assertions.objects),
    assertionCounts: new Set(recognition.assertions.counts),
    assertModules: new Set(recognition.assertions.modules ?? []),
    mockObjects: new Set(recognition.mocks.objects),
    mockCalls: new Map(Object.entries(recognition.mocks.calls)),
    configureMethod: new RegExp(recognition.mocks.configureMethod),
    mockContextMember: recognition.mocks.contextMember,
    mockController: recognition.mocks.controller,
  };
}

/**
 * The API of the test runner whose tests are being inventoried. `inventoryTests` is synchronous and sets it for the
 * duration of one call; outside a call nothing is recognized.
 */
let runner: RunnerApi = runnerApi({
  modules: [],
  globals: false,
  tests: [],
  suites: [],
  modifiers: [],
  shorthands: {},
  expectedFailure: [],
  registrationFactories: [],
  tableFactories: [],
  hooks: { beforeEach: [], beforeAll: [], afterEach: [], afterAll: [] },
  runtimeExports: [],
  assertions: { expect: [], typeLevel: [], objects: [], counts: [] },
  mocks: { objects: [], calls: {}, configureMethod: '(?!)' },
});

/**
 * The id of the test registered in `file` under `suitePath` and `name`. Registrations that share all three (the same
 * literal title twice, two `<dynamic test>`s, two anonymous callbacks) are told apart by `disambiguateTestIds`.
 */
/** How many `const` aliases of a test context (`const c = t; const d = c`) assertion counting follows. */
const ALIAS_DEPTH = 20;
/** Rounds a fixpoint or worklist of the inventory runs by default; past them, what it decides is unknown. */
const DEFAULT_ITERATION_LIMIT = 10_000;
/**
 * At most this many rounds for each fixpoint or worklist of the inventory; past it, what it decides is unknown. Set
 * for the duration of one `inventoryTests` call from its `iterationLimit` option (calls are synchronous).
 */
let iterationLimit = DEFAULT_ITERATION_LIMIT;

/** Record that a fixpoint or worklist stopped at the iteration limit; its result is then read as unknown. */
function iterationCapHit(where: string): void {
  logEvent(
    'debug',
    `test inventory: ${where} stopped after ${iterationLimit} iterations; its result is read as unknown`,
    {
      event: 'inventory-iteration-cap',
    },
  );
}

export function testId(file: string, suitePath: string[], name: string): string {
  return stableId('T', { file: file.split('\\').join('/'), suitePath, name });
}

/**
 * Give every registration an id of its own. The first registration (in source order) of a file, suite path and name
 * keeps `testId`, so the id of a test that shares them with no other is unchanged; each later one gets the ordinal of
 * its place among them as a suffix (`T-…#2`, `T-…#3`). The runner still reports them all under one full name, so
 * whatever is matched by that name (run results, mutator kills) cannot tell them apart and is credited to none of
 * them (see `TestNameIndex`).
 */
export function disambiguateTestIds(tests: TestCaseType[]): void {
  const groups = new Map<string, TestCaseType[]>();

  for (const test of tests) {
    const group = groups.get(test.id);

    if (group) group.push(test);
    else groups.set(test.id, [test]);
  }

  for (const [id, group] of groups) {
    if (group.length < 2) continue;
    // In source order: by line, then by the order the inventory met them (`sort` is stable).
    const ordered = [...group].sort(
      (a, b) => (a.location.range?.start ?? 0) - (b.location.range?.start ?? 0),
    );

    ordered.forEach((test, index) => {
      if (index > 0) test.id = `${id}#${index + 1}`;
    });
  }
}

/**
 * Whether a file uses the project's test runner (see `TestInventory`'s `usesRunner`): a value import or an
 * `import x = require(…)` of one of the runner's modules, a `require` of one anywhere in the file, or a call of a name
 * of the runner's API (`describe(…)`, `test[key](…)`, a global or a name a local module hands out). A re-export
 * (`export { test } from 'node:test'`) and a type import use nothing.
 */
function usesRunner(source: ts.SourceFile): boolean {
  const cached = usesRunnerCache.get(source);

  if (cached && cached.runner === runner) return cached.value;
  // A module loading itself back (`a` imports `b` on demand, `b` imports `a`): its own code decides it.
  usesRunnerCache.set(source, { runner, value: false });
  const value = readsRunner(source);
  usesRunnerCache.set(source, { runner, value });

  return value;
}

/**
 * Whether a module uses the runner, itself or through the local modules it imports statically (as `usesRunner` is
 * extended by the inventory's local dependencies); a relative import that does not resolve may load anything.
 */
function usesRunnerThrough(source: ts.SourceFile, seen = new Set<ts.SourceFile>()): boolean {
  if (seen.has(source)) return false;
  seen.add(source);

  if (usesRunner(source)) return true;

  return source.statements.some((statement) => {
    // Loaded at run time, a module that hands out the runner's API (`export { test } from 'node:test'`) may be used
    // for it in ways the loading file's names do not show (`const { test } = await import('./support.mjs')`).
    if (
      ts.isExportDeclaration(statement) &&
      !statement.isTypeOnly &&
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      runner.modules.has(statement.moduleSpecifier.text)
    )
      return true;
    const specifier =
      (ts.isImportDeclaration(statement) && !statement.importClause?.isTypeOnly) ||
      (ts.isExportDeclaration(statement) && !statement.isTypeOnly)
        ? statement.moduleSpecifier
        : undefined;

    if (specifier === undefined || !ts.isStringLiteral(specifier) || !/^\.\.?\//.test(specifier.text))
      return false;
    const declaration = runnerChecker?.getSymbolAtLocation(specifier)?.valueDeclaration;

    return !declaration || !ts.isSourceFile(declaration) || usesRunnerThrough(declaration, seen);
  });
}

/**
 * The local module a literal relative dynamic import loads (`await import('./suite.mjs')`), resolved as the
 * importing file's static imports are; undefined when it does not resolve to a source file of the program.
 */
function dynamicallyImportedSource(node: ts.CallExpression): ts.SourceFile | undefined {
  const argument = node.arguments[0] && skipParens(node.arguments[0]);

  if (argument === undefined || !ts.isStringLiteralLike(argument)) return undefined;
  const declaration = runnerChecker?.getSymbolAtLocation(argument)?.valueDeclaration;

  return declaration && ts.isSourceFile(declaration) ? declaration : undefined;
}

const usesRunnerCache = new WeakMap<ts.SourceFile, { runner: RunnerApi; value: boolean }>();

function readsRunner(source: ts.SourceFile): boolean {
  const apiNames = new Set([
    ...runner.tests,
    ...runner.suites,
    ...runner.hooks,
    ...runner.shorthands.keys(),
    ...runner.mockObjects,
    ...runner.expect,
  ]);

  for (const statement of source.statements) {
    if (
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      runner.modules.has(statement.moduleSpecifier.text)
    ) {
      const clause = statement.importClause;
      const bindings = clause?.namedBindings;

      if (
        clause &&
        !clause.isTypeOnly &&
        (clause.name !== undefined ||
          (bindings !== undefined &&
            (ts.isNamespaceImport(bindings) || bindings.elements.some((element) => !element.isTypeOnly))))
      )
        return true;
    }

    if (
      ts.isImportEqualsDeclaration(statement) &&
      !statement.isTypeOnly &&
      ts.isExternalModuleReference(statement.moduleReference) &&
      ts.isStringLiteralLike(statement.moduleReference.expression) &&
      runner.modules.has(statement.moduleReference.expression.text)
    )
      return true;
  }

  return descendants(source).some((node) => {
    // `const load = require; load('node:test')`: CommonJS's `require` used as a value, not called, may load anything.
    if (ts.isIdentifier(node) && node.text === 'require' && isCommonJsRequire(node)) {
      let use: ts.Node = node;

      while (ts.isParenthesizedExpression(use.parent)) use = use.parent;
      const parent = use.parent;
      const called = ts.isCallExpression(parent) && parent.expression === use;
      const declared =
        (ts.isVariableDeclaration(parent) || ts.isFunctionDeclaration(parent) || ts.isParameter(parent)) &&
        parent.name === node;

      if (!called && !declared) return true;
    }

    // `globalThis[key]`, `globalThis.describe`: a global reached by a name not read, or the runner's own.
    if (
      (ts.isElementAccessExpression(node) || ts.isPropertyAccessExpression(node)) &&
      ts.isIdentifier(skipParens(node.expression)) &&
      GLOBAL_OBJECTS.has((skipParens(node.expression) as ts.Identifier).text)
    ) {
      const member = memberName(node);

      return member === undefined || apiNames.has(member);
    }

    if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return false;

    if (loadsUnreadCode(node)) return true;

    if (!ts.isCallExpression(node)) return false;

    if (runner.modules.has(requiredModule(node) ?? '')) return true;
    const root = rootIdentifierNode(skipParens(node.expression));

    if (root === undefined) return false;
    const name = runnerName(root);

    return name !== NOT_RUNNER && (name === NAMESPACE || apiNames.has(name.split('.')[0] ?? ''));
  });
}

/**
 * Whether a call loads or runs code at run time that may be the runner, which static analysis cannot rule out: a
 * dynamic `import()` other than of a Node.js builtin that is not the runner (`import('node:test')`, `import(name)`,
 * `import('./suite.mjs')`), a `require` of a name that is not a literal, `createRequire` and the function it makes,
 * `process.getBuiltinModule`, `eval` and `Function`.
 */
function loadsUnreadCode(node: ts.CallExpression | ts.NewExpression): boolean {
  const callee = skipParens(node.expression);
  const first = node.arguments?.[0] && skipParens(node.arguments[0]);
  const literal = first !== undefined && ts.isStringLiteralLike(first) ? first.text : undefined;
  const plainBuiltin = (name: string) =>
    !runner.modules.has(name) &&
    (name.startsWith('node:') || builtinModules.includes(name.split('/')[0] ?? ''));

  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
    // `await import('./suite.mjs')` is followed as a static import is: it loads the runner when that module does.
    if (literal !== undefined && (literal.startsWith('./') || literal.startsWith('../'))) {
      const loaded = dynamicallyImportedSource(node);

      return loaded === undefined || usesRunnerThrough(loaded);
    }

    return literal === undefined || !plainBuiltin(literal);
  }

  // `createRequire(import.meta.url)('node:test')`: the function a call returns, called.
  if (ts.isCallExpression(callee)) return loadsUnreadCode(callee);
  const name = ts.isIdentifier(callee)
    ? callee.text
    : ts.isPropertyAccessExpression(callee)
      ? callee.name.text
      : undefined;

  if (name === 'createRequire' || name === 'eval' || name === 'Function') return true;

  if (name === 'getBuiltinModule') return literal === undefined || !plainBuiltin(literal);

  // `module.require(name)`.
  if (name === 'require' && ts.isPropertyAccessExpression(callee))
    return literal === undefined || runner.modules.has(literal);

  return requireFunction(callee) && literal === undefined;
}

/** Modules of test runners, any of which may be another runner than the project's. */
const RUNNER_MODULES = new Set([
  'bun:test',
  'vitest',
  '@jest/globals',
  'node:test',
  'mocha',
  'ava',
  'tap',
  'tape',
  'uvu',
]);
/** Deno's test modules: `@std/testing/bdd`, `jsr:@std/testing/bdd`, `https://deno.land/std@0.224.0/testing/bdd.ts`. */
const DENO_TESTING =
  /^(?:jsr:)?@std\/testing(?:@[^/]*)?(?:\/|$)|^https:\/\/deno\.land\/std(?:@[^/]*)?\/testing\//;

/**
 * The API of another test runner a file uses, as it names it (`bun:test`, `Deno.test`): a module of one imported or
 * required (other than the project runner's own modules), or Deno's global `Deno.test`.
 */
function foreignRunner(source: ts.SourceFile): { foreignRunner?: string } {
  const other = (name: string) =>
    !runner.modules.has(name) && (RUNNER_MODULES.has(name) || DENO_TESTING.test(name));

  for (const node of descendants(source)) {
    let loaded: string | undefined;

    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      // Types only (`import type { TestContext } from 'vitest'`, `import { type TestContext } from 'vitest'`) use no API.
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      const typesOnly =
        clause !== undefined &&
        (clause.isTypeOnly ||
          (clause.name === undefined &&
            bindings !== undefined &&
            ts.isNamedImports(bindings) &&
            bindings.elements.length > 0 &&
            bindings.elements.every((element) => element.isTypeOnly)));

      if (!typesOnly) loaded = node.moduleSpecifier.text;
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      // A re-export of the API (`export { test } from 'bun:test'`), not of types only.
      const clause = node.exportClause;
      const typesOnly =
        node.isTypeOnly ||
        (clause !== undefined &&
          ts.isNamedExports(clause) &&
          clause.elements.length > 0 &&
          clause.elements.every((element) => element.isTypeOnly));

      if (!typesOnly) loaded = node.moduleSpecifier.text;
    } else if (ts.isCallExpression(node)) {
      loaded = requiredModule(node);
      const callee = skipParens(node.expression);

      if (
        loaded === undefined &&
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === 'Deno' &&
        callee.name.text === 'test'
      )
        return { foreignRunner: 'Deno.test' };
    }

    if (loaded !== undefined && other(loaded)) return { foreignRunner: loaded };
  }

  return {};
}

/** Packages that assert or mock and register no tests, called at the top level of a test file for setup. */
const ASSERTION_OR_MOCK_PACKAGES = new Set([
  'chai',
  'expect',
  'power-assert',
  'should',
  'sinon',
  'testdouble',
  'jest-mock',
  'nock',
  'msw',
  'fetch-mock',
  'mockdate',
  'timekeeper',
]);
/** Scopes of such packages. */
const ASSERTION_OR_MOCK_SCOPES = ['@testing-library/', '@sinonjs/', '@vitest/', '@jest/', '@mswjs/'];

/** The package a bare module specifier names (`lodash/fp` is `lodash`, `@scope/pkg/x` is `@scope/pkg`). */
function packageName(specifier: string): string {
  const parts = specifier.split('/');

  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? specifier);
}

/** The package a name is bound to by an import or a `require` of a bare specifier, if any. */
function boundPackage(identifier: ts.Identifier): string | undefined {
  for (const specifier of boundSpecifiers(identifier)) {
    if (specifier.startsWith('.') || specifier.startsWith('/') || builtinSpecifier(specifier)) continue;

    if (/^[a-z][a-z0-9+.-]*:/i.test(specifier)) continue;

    return packageName(specifier);
  }

  return undefined;
}

/** Whether a module specifier names a Node.js builtin (`node:path`, `path`, `fs/promises`). */
function builtinSpecifier(specifier: string): boolean {
  return specifier.startsWith('node:') || builtinModules.includes(specifier.split('/')[0] ?? '');
}

/** The module specifiers of the imports or `require`s that bind a name (`import { join } from 'node:path'`). */
function boundSpecifiers(identifier: ts.Identifier): string[] {
  const specifiers: string[] = [];

  for (const declaration of runnerChecker?.getSymbolAtLocation(identifier)?.declarations ?? []) {
    let node: ts.Node = declaration;

    if (ts.isImportSpecifier(node) || ts.isImportClause(node) || ts.isNamespaceImport(node)) {
      while (!ts.isImportDeclaration(node) && node.parent) node = node.parent;

      if (
        ts.isImportDeclaration(node) &&
        !node.importClause?.isTypeOnly &&
        ts.isStringLiteral(node.moduleSpecifier)
      )
        specifiers.push(node.moduleSpecifier.text);
    } else {
      while (ts.isBindingElement(node)) node = node.parent.parent;
      const loaded =
        ts.isVariableDeclaration(node) && node.initializer ? requiredModule(node.initializer) : undefined;

      if (loaded !== undefined) specifiers.push(loaded);
    }
  }

  return specifiers;
}

/** Path and URL helpers of Node.js, which compute values and load nothing. */
const INERT_MODULES = new Set(['path', 'node:path', 'path/posix', 'node:path/posix', 'url', 'node:url']);

/**
 * Whether a package or module a file loads by its specifier may run code that registers tests: any bare package,
 * other than the runner's own modules and packages that only assert or mock. Relative modules are followed instead,
 * and Node.js builtins register nothing (the runner's `node:test` is the runner's API, read as such).
 */
function loadsPackageCode(specifier: string): boolean {
  if (/^\.\.?(?:\/|$)/.test(specifier) || builtinSpecifier(specifier) || runner.modules.has(specifier))
    return false;
  const name = packageName(specifier);

  return !(
    runner.modules.has(name) ||
    ASSERTION_OR_MOCK_PACKAGES.has(name) ||
    ASSERTION_OR_MOCK_SCOPES.some((scope) => name.startsWith(scope))
  );
}

/**
 * Whether a test file's name is one of the runner's own test file patterns (`*.test.*`, `*.spec.*`, Node's
 * `*-test.*`, `*_test.*`, `test-*`, `test.*`), as opposed to a file matched only by a directory glob (`**\/test/**`),
 * which may well be a helper.
 */
function primaryTestFile(file: string): boolean {
  const name = path.basename(file);

  return (
    /\.(?:test|spec)\.[^.]+$/.test(name) ||
    /[-_]test\.[^.]+$/.test(name) ||
    /^test(?:-.+|\.[^.]+)$/.test(name)
  );
}

/**
 * How a module loads a package by its specifier: `none` for a relative module (followed on its own), a Node.js builtin,
 * the runner's own modules and packages that only assert or mock; `package` otherwise.
 */
function packageLoad(specifier: string): 'none' | 'package' {
  return loadsPackageCode(specifier) ? 'package' : 'none';
}

/** Members of the runner's mock object that run a function they are given right away (`vi.hoisted(fn)`). */
const RUNS_ARGUMENT_NOW = new Set(['hoisted', 'isolateModules', 'isolateModulesAsync']);

/**
 * Whether a call a module makes while it loads is known to register no test: `Symbol(…)`, `Object.freeze(…)`,
 * `new URL(…)`, a function of Node's path or URL helpers, Node's `createRequire(…)`, a `require` of a literal local
 * module, builtin or (in `loose` mode, as a binding) package, and the runner's hook and configuration API
 * (`beforeAll(fn)`, `vi.mock(path, factory)`, `jest.setTimeout(n)`, `mock.timers.enable()`), whose callbacks run later.
 * Its arguments must be inert too (`inertExpression`).
 */
function inertCall(node: ts.CallExpression | ts.NewExpression, strict: boolean, statement: boolean): boolean {
  const callee = skipParens(node.expression);
  const args = node.arguments ?? [];
  const first = args[0] && skipParens(args[0]);
  const literal = first !== undefined && ts.isStringLiteralLike(first) ? first.text : undefined;
  const global = (identifier: ts.Expression, name: string) =>
    ts.isIdentifier(identifier) &&
    identifier.text === name &&
    (runnerChecker?.getSymbolAtLocation(identifier)?.declarations ?? []).every((declaration) =>
      ambientDeclaration(declaration),
    );
  const inertArguments = () => args.every((argument) => inertExpression(argument, strict));

  // A dynamic import runs the module when it settles: only a local module (followed) or a builtin.
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
    return literal !== undefined && packageLoad(literal) === 'none';

  // `require('pkg')` as a statement loads it for its side effects; bound, it counts as an import does.
  if (ts.isCallExpression(node) && requireFunction(callee))
    return literal !== undefined && (packageLoad(literal) === 'none' || (!strict && !statement));

  if (ts.isNewExpression(node)) return global(callee, 'URL') && inertArguments();

  if (global(callee, 'Symbol')) return inertArguments();

  if (ts.isPropertyAccessExpression(callee) && global(skipParens(callee.expression), 'Object'))
    return callee.name.text === 'freeze' && inertArguments();

  if (nodeCreateRequire(callee)) return inertArguments();
  let root: ts.Expression = callee;
  const members: string[] = [];

  while (ts.isPropertyAccessExpression(root)) {
    members.unshift(root.name.text);
    root = skipParens(root.expression);
  }

  if (!ts.isIdentifier(root)) return false;

  if (boundSpecifiers(root).some((specifier) => INERT_MODULES.has(specifier))) return inertArguments();
  const resolved = runnerExport(callee);

  // The runner's hooks (`beforeAll(fn)`, `before(fn)`): their callbacks run around tests, which they cannot register.
  if (resolved !== undefined && runner.hooks.has(resolved.name)) return inertArguments();
  const name = runnerName(root);

  // The runner's mock and expectation objects (`vi.mock`, `jest.setTimeout`, `mock.timers.enable`, `expect.extend`),
  // other than the members that run a function right away.
  return (
    name !== NOT_RUNNER &&
    (runner.mockObjects.has(name) || runner.expect.has(name)) &&
    !members.some((member) => RUNS_ARGUMENT_NOW.has(member)) &&
    inertArguments()
  );
}

/**
 * Whether evaluating an expression at module scope can run no code: literals, templates without substitutions,
 * function, arrow and inert class expressions, object and array literals of inert members (no spread; methods,
 * getters and setters are only defined; computed keys only as literals), names declared in the file or imported, an
 * `import.meta` read, and type assertions, `satisfies`, non-null assertions and parentheses around one of these; and
 * the calls `inertCall` allows. Anything else (a member read of another value, which may be a getter, `await`,
 * spread, assignment, a template with substitutions, other calls and `new`) may run code.
 */
function inertExpression(expression: ts.Expression, strict: boolean): boolean {
  const value = skipValueWrappers(expression);

  if (
    ts.isStringLiteralLike(value) ||
    ts.isNumericLiteral(value) ||
    ts.isBigIntLiteral(value) ||
    ts.isRegularExpressionLiteral(value) ||
    value.kind === ts.SyntaxKind.TrueKeyword ||
    value.kind === ts.SyntaxKind.FalseKeyword ||
    value.kind === ts.SyntaxKind.NullKeyword ||
    ts.isFunctionExpression(value) ||
    ts.isArrowFunction(value) ||
    ts.isMetaProperty(value)
  )
    return true;

  if (ts.isClassExpression(value)) return inertClass(value, strict);

  // `-1`, `!true`, `void 0`, `typeof x` of an inert operand.
  if (ts.isPrefixUnaryExpression(value)) return inertExpression(value.operand, strict);

  if (ts.isVoidExpression(value) || ts.isTypeOfExpression(value))
    return inertExpression(value.expression, strict);

  // `import.meta.url`: a read of the module's own metadata.
  if (ts.isPropertyAccessExpression(value) && ts.isMetaProperty(skipParens(value.expression))) return true;

  if (ts.isIdentifier(value)) {
    if (value.text === 'undefined') return true;
    const declarations = runnerChecker?.getSymbolAtLocation(value)?.declarations ?? [];

    return (
      declarations.length > 0 &&
      declarations.every((declaration) => declaration.getSourceFile() === value.getSourceFile())
    );
  }

  if (ts.isArrayLiteralExpression(value))
    return value.elements.every(
      (element) =>
        ts.isOmittedExpression(element) || (!ts.isSpreadElement(element) && inertExpression(element, strict)),
    );

  if (ts.isObjectLiteralExpression(value))
    return value.properties.every((property) => {
      if (ts.isSpreadAssignment(property)) return false;

      if (property.name && ts.isComputedPropertyName(property.name)) {
        const key = skipParens(property.name.expression);

        if (!ts.isStringLiteralLike(key) && !ts.isNumericLiteral(key)) return false;
      }

      if (ts.isPropertyAssignment(property)) return inertExpression(property.initializer, strict);

      if (ts.isShorthandPropertyAssignment(property)) return inertExpression(property.name, strict);

      // Methods are only defined. A getter or setter runs when the object is read, destructured or spread, which may
      // happen anywhere: an object literal with one is not inert.
      return !ts.isGetAccessorDeclaration(property) && !ts.isSetAccessorDeclaration(property);
    });

  if (ts.isCallExpression(value) || ts.isNewExpression(value)) return inertCall(value, strict, false);

  return false;
}

/**
 * Whether defining a class runs no code: no decorators, no static block, no computed member name but a literal, no
 * static field initialised with anything but an inert expression, and a base class that is inert to evaluate.
 */
function inertClass(node: ts.ClassLikeDeclaration, strict: boolean): boolean {
  if (ts.canHaveDecorators(node) && (ts.getDecorators(node)?.length ?? 0) > 0) return false;

  for (const clause of node.heritageClauses ?? [])
    if (
      clause.token === ts.SyntaxKind.ExtendsKeyword &&
      !clause.types.every((type) => inertExpression(type.expression, strict))
    )
      return false;

  return node.members.every((member) => {
    if (ts.isClassStaticBlockDeclaration(member)) return false;

    if (ts.canHaveDecorators(member) && (ts.getDecorators(member)?.length ?? 0) > 0) return false;

    for (const parameter of ts.isConstructorDeclaration(member) ? member.parameters : [])
      if ((ts.getDecorators(parameter)?.length ?? 0) > 0) return false;

    if (member.name && ts.isComputedPropertyName(member.name)) {
      const key = skipParens(member.name.expression);

      if (!ts.isStringLiteralLike(key) && !ts.isNumericLiteral(key)) return false;
    }

    return (
      !ts.isPropertyDeclaration(member) ||
      !member.initializer ||
      !(ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Static) ||
      inertExpression(member.initializer, strict)
    );
  });
}

/** `module.exports`, `module.exports.name` or `exports.name`, with `module` and `exports` CommonJS's own. */
function commonJsExportsTarget(target: ts.Expression): boolean {
  const value = skipParens(target);
  const own = (identifier: ts.Expression, name: string) =>
    ts.isIdentifier(identifier) &&
    identifier.text === name &&
    // In a JavaScript file TypeScript records the export assignments themselves as declarations of `module`: only a
    // name the code declares (a variable, parameter, function, class or import) is not CommonJS's.
    (runnerChecker?.getSymbolAtLocation(identifier)?.declarations ?? []).every(
      (declaration) =>
        ambientDeclaration(declaration) ||
        !(
          ts.isVariableDeclaration(declaration) ||
          ts.isParameter(declaration) ||
          ts.isBindingElement(declaration) ||
          ts.isFunctionDeclaration(declaration) ||
          ts.isClassDeclaration(declaration) ||
          ts.isImportSpecifier(declaration) ||
          ts.isImportClause(declaration) ||
          ts.isNamespaceImport(declaration) ||
          ts.isImportEqualsDeclaration(declaration)
        ),
    );
  const moduleExports = (node: ts.Expression) =>
    ts.isPropertyAccessExpression(node) &&
    node.name.text === 'exports' &&
    own(skipParens(node.expression), 'module');

  if (moduleExports(value)) return true;

  return (
    ts.isPropertyAccessExpression(value) &&
    (moduleExports(skipParens(value.expression)) || own(skipParens(value.expression), 'exports'))
  );
}

/** Whether a node carries the `declare` modifier. */
function declaredAmbient(node: ts.Node): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)
  );
}

/**
 * Whether a module statement runs no code that could register tests when the module loads (see `moduleRunsCode`).
 * `strict`: a package imported by name counts as running code (a test file of the runner's own pattern, whose
 * imports may well register tests); otherwise only a package loaded for its side effects or re-exported whole does.
 */
function inertStatement(statement: ts.Statement, strict: boolean): boolean {
  if (ts.isEmptyStatement(statement) || declaredAmbient(statement)) return true;

  if (
    ts.isInterfaceDeclaration(statement) ||
    ts.isTypeAliasDeclaration(statement) ||
    ts.isFunctionDeclaration(statement)
  )
    return true;

  if (ts.isImportDeclaration(statement)) {
    const clause = statement.importClause;

    if (clause?.isTypeOnly || !ts.isStringLiteralLike(statement.moduleSpecifier)) return true;

    if (packageLoad(statement.moduleSpecifier.text) === 'none') return true;
    const bindings = clause?.namedBindings;
    // Only types imported (`import { type X } from 'pkg'`) bind nothing that runs.
    const typesOnly =
      clause !== undefined &&
      clause.name === undefined &&
      bindings !== undefined &&
      ts.isNamedImports(bindings) &&
      bindings.elements.length > 0 &&
      bindings.elements.every((element) => element.isTypeOnly);

    return typesOnly || (clause !== undefined && !strict);
  }

  if (ts.isImportEqualsDeclaration(statement)) {
    if (statement.isTypeOnly || !ts.isExternalModuleReference(statement.moduleReference)) return true;
    const specifier = statement.moduleReference.expression;

    return ts.isStringLiteralLike(specifier) && (packageLoad(specifier.text) === 'none' || !strict);
  }

  if (ts.isExportDeclaration(statement)) {
    if (statement.isTypeOnly || !statement.moduleSpecifier) return true;

    if (!ts.isStringLiteralLike(statement.moduleSpecifier)) return false;

    if (packageLoad(statement.moduleSpecifier.text) === 'none') return true;
    // `export * from 'pkg'` re-exports it whole; `export { x } from 'pkg'` binds as an import does.
    const clause = statement.exportClause;

    return clause !== undefined && ts.isNamedExports(clause) && !strict;
  }

  if (ts.isExportAssignment(statement)) return inertExpression(statement.expression, strict);

  if (ts.isClassDeclaration(statement)) return inertClass(statement, strict);

  if (ts.isEnumDeclaration(statement))
    return (
      (ts.getCombinedModifierFlags(statement) & ts.ModifierFlags.Const) !== 0 ||
      statement.members.every((member) => !member.initializer || inertExpression(member.initializer, strict))
    );

  if (ts.isVariableStatement(statement))
    return statement.declarationList.declarations.every((declaration) => {
      if (!declaration.initializer) return true;

      if (!inertExpression(declaration.initializer, strict)) return false;

      if (ts.isIdentifier(declaration.name)) return true;

      // Destructuring iterates an array pattern; an object pattern reads members, which is inert only on what is
      // known not to have getters: an object literal, or a module bound by `require`.
      if (!ts.isObjectBindingPattern(declaration.name)) return false;
      const value = skipValueWrappers(declaration.initializer);

      return (
        (ts.isObjectLiteralExpression(value) ||
          (ts.isCallExpression(value) && requireFunction(value.expression))) &&
        declaration.name.elements.every(
          (element) =>
            !element.dotDotDotToken &&
            ts.isIdentifier(element.name) &&
            // A computed key runs its expression: only a literal one is inert.
            (!element.propertyName ||
              !ts.isComputedPropertyName(element.propertyName) ||
              ts.isStringLiteralLike(skipParens(element.propertyName.expression)) ||
              ts.isNumericLiteral(skipParens(element.propertyName.expression))) &&
            (!element.initializer || inertExpression(element.initializer, strict)),
        )
      );
    });

  // A call on its own: only one `inertCall` allows (the runner's hooks, `vi.mock`, a `require` of a local module).
  if (ts.isExpressionStatement(statement)) {
    const value = skipValueWrappers(statement.expression);

    if (ts.isCallExpression(value)) return inertCall(value, strict, true);

    // CommonJS exports (`module.exports = { … }`, `exports.drop = function () {}`): a plain object with no setters.
    if (
      ts.isBinaryExpression(value) &&
      value.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      commonJsExportsTarget(value.left)
    )
      return inertExpression(value.right, strict);

    // A directive (`'use strict'`) or another literal.
    return ts.isStringLiteralLike(value);
  }

  return false;
}

const moduleRunsCodeCache = new WeakMap<
  ts.SourceFile,
  { runner: RunnerApi; strict: boolean; value: boolean }[]
>();

/**
 * Whether a module may run code while it loads that could register tests. Decided by what is known to run none: the
 * module is inert only when every one of its statements is (`inertStatement`): imports and exports of modules that
 * pass the package rule, declarations of functions, types, inert classes and enums, and variables initialised with
 * inert expressions. Anything else (a call other than an inert one, `await`, a loop, spread, assignment, a member read
 * that may be a getter, a decorator) may run code.
 */
function moduleRunsCode(source: ts.SourceFile, strict: boolean): boolean {
  const cached = moduleRunsCodeCache
    .get(source)
    ?.find((entry) => entry.runner === runner && entry.strict === strict);

  if (cached) return cached.value;
  const value = !source.statements.every((statement) => inertStatement(statement, strict));
  const entries = (moduleRunsCodeCache.get(source) ?? []).filter((entry) => entry.runner === runner);
  entries.push({ runner, strict, value });
  moduleRunsCodeCache.set(source, entries);

  return value;
}

/** `require('./data.json')` or `import('./data.json', …)` of a local JSON file that exists: data, no code. */
function loadsLocalJson(node: ts.CallExpression): boolean {
  const first = node.arguments[0] && skipParens(node.arguments[0]);

  return (
    first !== undefined &&
    ts.isStringLiteralLike(first) &&
    (node.expression.kind === ts.SyntaxKind.ImportKeyword || requireFunction(node.expression)) &&
    localJsonModule(first)
  );
}

/**
 * A top-level `const x = require('pkg')` or `const { a, b: c } = require('pkg')` of a bare package whose bindings are
 * used only inside function bodies, as an ES module's named import of it (`import { a } from 'pkg'`) would be: it
 * binds the package and runs nothing of it at the file's top level.
 */
function boundPackageRequire(declaration: ts.VariableDeclaration): boolean {
  const value = declaration.initializer && skipParens(declaration.initializer);

  if (
    !value ||
    !ts.isCallExpression(value) ||
    !requireFunction(value.expression) ||
    (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) === 0
  )
    return false;
  const first = value.arguments[0] && skipParens(value.arguments[0]);

  if (
    first === undefined ||
    !ts.isStringLiteralLike(first) ||
    /^\.\.?(?:\/|$)/.test(first.text) ||
    runner.modules.has(first.text)
  )
    return false;
  const names: ts.Identifier[] = [];

  if (ts.isIdentifier(declaration.name)) names.push(declaration.name);
  else if (ts.isObjectBindingPattern(declaration.name)) {
    for (const element of declaration.name.elements) {
      if (
        element.dotDotDotToken ||
        element.initializer ||
        !ts.isIdentifier(element.name) ||
        (element.propertyName && !ts.isIdentifier(element.propertyName))
      )
        return false;
      names.push(element.name);
    }
  } else return false;
  const symbols = new Set(names.map((name) => runnerChecker?.getSymbolAtLocation(name)));
  const insideFunction = (node: ts.Node): boolean => {
    for (let current = node.parent; current && !ts.isSourceFile(current); current = current.parent)
      if (isFunctionLike(current) || ts.isConstructorDeclaration(current) || ts.isAccessor(current))
        return true;

    return false;
  };

  return descendants(declaration.getSourceFile()).every(
    (node) =>
      !ts.isIdentifier(node) ||
      names.includes(node) ||
      !symbols.has(runnerChecker?.getSymbolAtLocation(node)) ||
      insideFunction(node),
  );
}

/**
 * Whether a relative specifier names a JSON file that exists (`import data from './d.json' with { type: 'json' }`,
 * `require('./d.json')`): loading it parses data and runs no code.
 */
function localJsonModule(specifier: ts.StringLiteralLike): boolean {
  if (!/\.json$/i.test(specifier.text)) return false;

  return ts.sys.fileExists(path.resolve(path.dirname(specifier.getSourceFile().fileName), specifier.text));
}

/**
 * Whether a file, or a local module it loads (statically, by `require` or by a literal relative dynamic import, at any
 * depth, cycles ending), may run code while it loads that could register tests (`moduleRunsCode`), or loads a local
 * module that does not resolve. For a file of the runner's own test file pattern (`primaryTestFile`) a package imported
 * by name anywhere in that graph counts too.
 */
function loadsCode(source: ts.SourceFile): boolean {
  const strict = primaryTestFile(source.fileName);
  const seen = new Set<ts.SourceFile>([source]);
  const queue = [source];

  // Each module is queued once (`seen`); the cap guards the walk all the same, and stopping there may run code.
  for (let current = queue.shift(), rounds = 0; current; current = queue.shift(), rounds++) {
    if (rounds > iterationLimit) {
      iterationCapHit('the walk of local modules for code they run');

      return true;
    }

    if (moduleRunsCode(current, strict)) return true;

    for (const specifier of localSpecifiers(current)) {
      if (localJsonModule(specifier)) continue;
      const declaration = runnerChecker?.getSymbolAtLocation(specifier)?.valueDeclaration;

      if (!declaration || !ts.isSourceFile(declaration)) return true;

      if (seen.has(declaration) || declaration.isDeclarationFile) continue;
      seen.add(declaration);
      queue.push(declaration);
    }
  }

  return false;
}

/** Whether a function is called where it is written (`(() => suite())()`, `(function () { … }).call(this)`). */
function immediatelyInvoked(fn: ts.Node): boolean {
  let use: ts.Node = fn;

  while (ts.isParenthesizedExpression(use.parent)) use = use.parent;
  const parent = use.parent;

  if (ts.isCallExpression(parent) && parent.expression === use) return true;

  // `fn.call(…)`, `fn.apply(…)`.
  return (
    ts.isPropertyAccessExpression(parent) &&
    parent.expression === use &&
    ['call', 'apply'].includes(parent.name.text) &&
    ts.isCallExpression(parent.parent) &&
    parent.parent.expression === parent
  );
}

/**
 * The package a test file calls into while it loads (`import { suite } from 'some-lib'; suite()`), which may register
 * tests the runner reports under the file. Everything the module scope evaluates is read: blocks, `if`, loops, `try`,
 * `switch`, conditional, logical and comma expressions, call arguments, template literals, class static blocks and
 * field initialisers, and functions called where they are written (IIFEs); not the bodies of functions only defined.
 * A call counts when its callee starts from a name bound to a bare package, other than the runner's own modules,
 * Node.js builtins and packages that only assert or mock. Whether the call really runs is not decided: listing the
 * file is the safe side.
 */
function packageCall(source: ts.SourceFile): { packageCall?: string } {
  const cached = packageCallCache.get(source);

  if (cached && cached.runner === runner) return cached.value;
  const value = readPackageCall(source);
  packageCallCache.set(source, { runner, value });

  return value;
}

const packageCallCache = new WeakMap<ts.SourceFile, { runner: RunnerApi; value: { packageCall?: string } }>();

/** The relative module specifiers a file loads: static imports and re-exports, `require`, literal dynamic imports. */
function localSpecifiers(source: ts.SourceFile): ts.StringLiteralLike[] {
  const specifiers: ts.StringLiteralLike[] = [];
  const relative = (node: ts.Node | undefined): node is ts.StringLiteralLike =>
    node !== undefined && ts.isStringLiteralLike(node) && /^\.\.?(?:\/|$)/.test(node.text);

  for (const node of descendants(source)) {
    let specifier: ts.Node | undefined;

    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) specifier = node.moduleSpecifier;
    else if (ts.isExportDeclaration(node) && !node.isTypeOnly) specifier = node.moduleSpecifier;
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference))
      specifier = node.moduleReference.expression;
    else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword || requiredModule(node) !== undefined)
    )
      specifier = node.arguments[0] && skipParens(node.arguments[0]);

    if (relative(specifier)) specifiers.push(specifier);
  }

  return specifiers;
}

/**
 * The package call of a file or of a local module it loads, directly or through others (cycles end), with the module
 * that makes it when that is not the file itself; `unresolved` when a local module it loads does not resolve, which
 * may make any call.
 */
function reachedPackageCall(
  source: ts.SourceFile,
  root: string,
): { packageCall?: string; packageCallVia?: string; unresolved?: true } {
  const seen = new Set<ts.SourceFile>([source]);
  const queue = [source];

  for (let current = queue.shift(), rounds = 0; current; current = queue.shift(), rounds++) {
    if (rounds > iterationLimit) {
      iterationCapHit('the walk of local modules for package calls');

      return { unresolved: true };
    }
    const own = packageCall(current).packageCall;

    if (own !== undefined)
      return current === source
        ? { packageCall: own }
        : { packageCall: own, packageCallVia: toPosixRelative(root, current.fileName) };

    for (const specifier of localSpecifiers(current)) {
      if (localJsonModule(specifier)) continue;
      const declaration = runnerChecker?.getSymbolAtLocation(specifier)?.valueDeclaration;

      if (!declaration || !ts.isSourceFile(declaration)) return { unresolved: true };

      if (seen.has(declaration) || declaration.isDeclarationFile) continue;
      seen.add(declaration);
      queue.push(declaration);
    }
  }

  return {};
}

function readPackageCall(source: ts.SourceFile): { packageCall?: string } {
  let found: string | undefined;
  const visit = (node: ts.Node): void => {
    if (found !== undefined) return;

    // A function only defined runs nothing while the file loads; one called where it is written does.
    if (
      (ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isGetAccessorDeclaration(node) ||
        ts.isSetAccessorDeclaration(node) ||
        ts.isConstructorDeclaration(node)) &&
      !immediatelyInvoked(node)
    )
      return;

    if (ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isTaggedTemplateExpression(node)) {
      let callee: ts.Expression = skipParens(
        ts.isTaggedTemplateExpression(node) ? node.tag : node.expression,
      );

      // `suite().run()`, `lib.suite()`: the name the call chain starts from.
      while (
        ts.isPropertyAccessExpression(callee) ||
        ts.isElementAccessExpression(callee) ||
        ts.isCallExpression(callee)
      )
        callee = skipParens(callee.expression);
      const bound = ts.isIdentifier(callee) ? boundPackage(callee) : undefined;

      if (
        bound !== undefined &&
        !runner.modules.has(bound) &&
        !RUNNER_MODULES.has(bound) &&
        !ASSERTION_OR_MOCK_PACKAGES.has(bound) &&
        !ASSERTION_OR_MOCK_SCOPES.some((scope) => bound.startsWith(scope))
      ) {
        found = bound;

        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(source, visit);

  return found === undefined ? {} : { packageCall: found };
}

/**
 * Inventory the tests of a project statically: what each test registers, calls and asserts. `recognition` names the
 * test API of the project's test runner (its provider's `recognition`).
 */
export function inventoryTests(options: {
  root: string;
  config: VeritasConfig;
  recognition: TestRunnerRecognition;
  files?: string[];
  /**
   * Rounds each fixpoint or worklist of the analysis may run (default 10,000); past them, what it decides is read as
   * unknown (fail-safe), never looped on.
   */
  iterationLimit?: number;
}): TestInventory {
  const previous = runner;
  const previousChecker = runnerChecker;
  const previousLimit = iterationLimit;
  runner = runnerApi(options.recognition);
  iterationLimit = options.iterationLimit ?? DEFAULT_ITERATION_LIMIT;

  try {
    return inventory(options);
  } finally {
    runner = previous;
    runnerChecker = previousChecker;
    iterationLimit = previousLimit;
  }
}

/** The type checker of the inventory running, for `runnerName` to follow names imported from local modules. */
let runnerChecker: ts.TypeChecker | undefined;

function inventory(options: { root: string; config: VeritasConfig; files?: string[] }): TestInventory {
  const root = path.resolve(options.root);
  // Module resolution depends on the compiler options and files of this project, and so does what code reaches.
  resolvedModules.clear();
  projectReachCache.clear();
  const testFiles =
    options.files?.map((file) =>
      resolveInsideRoot(root, path.isAbsolute(file) ? path.relative(root, file) : file),
    ) ?? collectFiles(root, options.config.analysis.testInclude, options.config.analysis.exclude);
  const uniqueFiles = [...new Set(testFiles.map((file) => path.resolve(file)))].filter(isSourceFile);
  const projectFiles = collectFiles(
    root,
    options.config.analysis.include,
    options.config.analysis.exclude,
  ).filter((file) => !uniqueFiles.includes(path.resolve(file)) && !isTestSupportFile(root, file));
  const compilerOptions = readCompilerOptions(root, options.config);
  const program = ts.createProgram([...projectFiles, ...uniqueFiles], compilerOptions);
  const checker = program.getTypeChecker();
  runnerChecker = checker;
  const sourceFiles = new Map<string, ts.SourceFile>();

  for (const sourceFile of program.getSourceFiles())
    sourceFiles.set(path.resolve(sourceFile.fileName), sourceFile);
  // Assertion helpers and mock utilities kept with the source (`src/vitest/expectIssue.ts`, `src/test-utils.ts`)
  // are test code: they stay in the program so their imports resolve, but calls into them are followed as
  // helpers, not counted as project targets.
  const projectSet = new Set(
    projectFiles
      .map((file) => path.resolve(file))
      .filter((file) => {
        const source = sourceFiles.get(file);

        return !source || !importsRunnerRuntime(source);
      }),
  );
  const tests: TestCaseType[] = [];
  const diagnostics: { file: string; message: string }[] = [];

  const callInfoCache = new Map<Invocation, CallInfo>();
  const helperInfoCache = new Map<ts.Node, CallInfo>();

  for (const file of uniqueFiles) {
    const source = sourceFiles.get(file);

    if (!source) continue;

    for (const diagnostic of [
      ...program.getSyntacticDiagnostics(source),
      ...program.getSemanticDiagnostics(source),
    ]) {
      diagnostics.push({
        file: toPosixRelative(root, file),
        message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
      });
    }
    const ctx: Ctx = {
      checker,
      projectSet,
      root,
      program,
      compilerOptions,
      file,
      callInfo: callInfoCache,
      helperInfo: helperInfoCache,
    };
    const mocks = collectMocks(source, ctx);
    visitTests(source, [], [], file, mocks, ctx, tests);
  }
  disambiguateTestIds(tests);

  const edges: TestPropertyEdgeType[] = [];

  for (const test of tests) {
    for (const symbol of test.calledSymbols) {
      const evidence: TestPropertyEdgeType['evidence'] = [
        {
          kind: 'static_call',
          detail: 'Project symbol called from the test, directly, through a test helper or in shared setup',
          artifactIds: [],
        },
      ];

      if (test.targetCalls.some((call) => call.symbol === symbol && call.asserted)) {
        evidence.push({
          kind: 'direct_assertion',
          detail: 'Result of project symbol flows into an assertion',
          artifactIds: [],
        });
      }
      edges.push({
        id: stableId('E', { testId: test.id, symbol, propertyId: null }),
        testId: test.id,
        symbol,
        propertyId: null,
        evidence,
      });
    }
  }

  const usedCache = new Map<ts.SourceFile, ts.SourceFile[]>();
  // For module names TypeScript does not resolve itself, such as the argument of `vi.mock('./x')`.
  const resolveModule = (name: string, containingFile: string): ts.SourceFile | undefined => {
    const resolved = ts.resolveModuleName(name, containingFile, compilerOptions, ts.sys).resolvedModule;

    return resolved ? program.getSourceFile(resolved.resolvedFileName) : undefined;
  };
  const safety = moduleSafety(root, checker, resolveModule);
  /** Why the runner may report tests under a file that static analysis did not see (see `inexactNames`). */
  const inexactFile = (source: ts.SourceFile | undefined) => {
    if (
      !source ||
      !closedCollection(source, safety.local, !primaryTestFile(source.fileName)) ||
      safety.imports(source).unknown
    )
      return { inexactNames: 'open_collection' as const };
    // Modules the runner loads for a mock (`vi.mock(path)`, `vi.importActual(path)`) run their code too.
    const mocked = mockedModules(source);

    if (mocked === undefined) return { inexactNames: 'open_collection' as const };
    const roots: ts.SourceFile[] = [...safety.imports(source).locals];

    for (const name of mocked) {
      if (!name.startsWith('.') && !path.isAbsolute(name)) continue;
      const target = resolveModule(name, source.fileName);

      // A local module that cannot be followed may register anything.
      if (!target) return { inexactNames: 'open_collection' as const };
      roots.push(target);
    }
    // Every local module the file loads when it runs (not `import type`), and what those load in turn.
    const verdicts = safety.closure(roots).map((loaded) => safety.verdict(loaded));

    if (verdicts.includes('registers')) return { inexactNames: 'imported_registrations' as const };

    return verdicts.includes('open') ? { inexactNames: 'imported_open_module' as const } : {};
  };
  const files = uniqueFiles.map((file) => {
    const source = sourceFiles.get(file);
    // Every file the test loads, which is what decides whether something it reaches is unseen.
    const loaded = source ? localDependencies(source, checker, root) : [];
    const reached = [source, ...loaded.map((dependency) => sourceFiles.get(path.resolve(root, dependency)))];
    // A package called by the file or by a local module it loads, which may register tests under the file.
    const reachedCall = source ? reachedPackageCall(source, root) : {};
    // An unparsed file may run anything.
    const runsCode = !source || loadsCode(source);

    return {
      path: toPosixRelative(root, file),
      hash: sha256(readFileSync(file)),
      // Only the files whose code the test may run: mutation testing selects tests by these.
      dependencies: source ? usedDependencies(source, checker, root, usedCache, resolveModule) : [],
      // An unparsed file is unknown too.
      unseenReach:
        !source ||
        reached.some(
          (reachedFile) => reachedFile && hasUnseenReach(reachedFile, checker, !primaryTestFile(file)),
        ),
      ...inexactFile(source),
      // An unparsed file may use anything, and so may one that loads a local module the program did not parse.
      loadsCode: runsCode,
      usesRunner:
        !source ||
        reachedCall.unresolved === true ||
        usesRunner(source) ||
        loaded.some((dependency) => {
          const loadedSource = sourceFiles.get(path.resolve(root, dependency));

          return !loadedSource || usesRunner(loadedSource);
        }) ||
        reached.some((reachedFile) => reachedFile !== undefined && reachesUnfollowed(reachedFile, checker)),
      ...(source ? foreignRunner(source) : {}),
      ...(reachedCall.packageCall === undefined
        ? {}
        : {
            packageCall: reachedCall.packageCall,
            ...(reachedCall.packageCallVia === undefined
              ? {}
              : { packageCallVia: reachedCall.packageCallVia }),
          }),
    };
  });

  return TestInventory.parse({ tests, edges, files, diagnostics });
}

interface Ctx {
  checker: ts.TypeChecker;
  projectSet: Set<string>;
  root: string;
  program: ts.Program;
  compilerOptions: ts.CompilerOptions;
  /** Absolute path of the test file being analysed. */
  file: string;
  /** Per call: the project symbols it reaches. Also guards helper recursion. */
  callInfo: Map<Invocation, CallInfo>;
  helperInfo: Map<ts.Node, CallInfo>;
}

/**
 * A mock, or the part of an object holding mocks, by the variable at its root and the property path below it:
 * `onSave` is `{ onSave, [] }`, `props.onSave` is `{ props, ['onSave'] }`. An empty path is the whole value.
 */
interface MockReference {
  symbol: ts.Symbol;
  path: string[];
  /** Properties right below `path` that were not handed over (replaced by a later JSX attribute). */
  except?: string[];
}

/** Whether an assertion reading `keys` of a helper's result (`null`: all of it) reads what carries `target`. */
function keysMatch(keys: Set<string> | null | undefined, target: Target): boolean {
  return !target.resultKeys || !keys || target.resultKeys.some((key) => keys.has(key));
}

/** Whether handing over `given` hands over the mock `read` checks: the whole value, or a property above it. */
function covers(given: MockReference, read: MockReference): boolean {
  const below = read.path[given.path.length];

  return (
    given.symbol === read.symbol &&
    given.path.every((name, index) => read.path[index] === name) &&
    !(below !== undefined && given.except?.includes(below))
  );
}

/**
 * Code that runs a function: a call, a constructor call (`new X()`), a tagged template (`` tag`...` ``) or a JSX
 * element, which renders the component its tag names with the attributes as props.
 */
type Invocation =
  | ts.CallExpression
  | ts.NewExpression
  | ts.TaggedTemplateExpression
  | ts.JsxSelfClosingElement
  | ts.JsxOpeningElement;

function isInvocation(node: ts.Node): node is Invocation {
  return (
    ts.isCallExpression(node) ||
    ts.isNewExpression(node) ||
    ts.isTaggedTemplateExpression(node) ||
    isJsxInvocation(node)
  );
}

function isJsxInvocation(node: ts.Node): node is ts.JsxSelfClosingElement | ts.JsxOpeningElement {
  return ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node);
}

function calleeOf(node: Invocation): ts.Expression {
  if (isJsxInvocation(node)) return node.tagName as ts.Expression;

  return ts.isTaggedTemplateExpression(node) ? node.tag : node.expression;
}

/**
 * The values an invocation passes: its arguments, the substitutions of a tagged template, or the attribute values,
 * spread props and expression children of a JSX element (not positional: a component takes them as one object).
 */
function argumentsOf(node: Invocation): readonly ts.Expression[] {
  if (isJsxInvocation(node)) {
    const values: ts.Expression[] = [];

    for (const attribute of node.attributes.properties) {
      if (ts.isJsxSpreadAttribute(attribute)) values.push(attribute.expression);
      else if (attribute.initializer && ts.isJsxExpression(attribute.initializer)) {
        if (attribute.initializer.expression) values.push(attribute.initializer.expression);
      }
    }

    if (ts.isJsxOpeningElement(node))
      for (const child of node.parent.children)
        if (ts.isJsxExpression(child) && child.expression) values.push(child.expression);

    return values;
  }

  if (!ts.isTaggedTemplateExpression(node)) return node.arguments ?? [];

  return ts.isTemplateExpression(node.template)
    ? node.template.templateSpans.map((span) => span.expression)
    : [];
}

interface Target {
  symbol: string;
  /** The call's arguments are the project function's own (not a helper's or a method's on a project value). */
  ownArgs: boolean;
  /** A helper already asserts on this call's result. */
  assertedInside: boolean;
  /** The project call's result is (part of) what the call returns, so asserting on the call checks it. */
  flowsToResult: boolean;
  /** A component rendered as JSX (directly, or by a helper or local component): its output is in the document. */
  rendered?: boolean;
  /**
   * A component a helper returns as JSX (`function make() { return <Dialog />; }`): rendered only where the result
   * of a call to the helper is mounted, which each call decides.
   */
  deferred?: boolean;
  /**
   * Mocks (or objects holding mocks) declared outside the helper that the helper handed to this project call (`const
   * renderDialog = () => render(<Dialog onSave={onSave} />)`): asserting on how they were called checks what the
   * call did with them.
   */
  observedBy?: MockReference[];
  /**
   * A rendered component whose content in the test is only what the test itself supplies as children (`<Providers>
   * <Button>Go</Button></Providers>`): a query of the page may find just that content, so it does not observe it.
   */
  passThrough?: boolean;
  /**
   * The helper returns mocks (or an object holding them) it handed to this project call (`const props = { onNever:
   * vi.fn() }; render(<Card {...props} />); return props;`).
   */
  returnsMocks?: boolean;
  /**
   * The properties of the helper's result through which this call's output or the mocks handed to it come out
   * (`return { used, unused }` with only `used` handed over gives `['used']`); absent when it is the whole result.
   */
  resultKeys?: string[];
}

interface CallInfo {
  targets: Target[];
  /** The call runs a helper that contains an assertion. */
  helperAsserts: boolean;
  /** The call runs code static analysis cannot follow: a child process or a dynamic import. */
  opaque: boolean;
  /**
   * The call hands a test context to a local function that is also a test callback and is called elsewhere with
   * something that is not a context: its assertions on the context are not counted where it is followed from, so
   * whether this call asserts is not known (never read as no assertion).
   */
  assertionsUnknown?: boolean;
  /** The call runs a helper that asserts on a Testing Library query of the document (`screen.getByText(...)`). */
  observesDocument?: boolean;
}

interface BodyAnalysis {
  calls: { node: Invocation; target: Target }[];
  assertions: ts.CallExpression[];
  /** Calls in the body whose result (or a value derived from it) reaches an assertion subject. */
  asserted: Set<Invocation>;
  unresolvedImports: Set<string>;
  helperAsserts: boolean;
  opaque: boolean;
  /** A call runs a helper whose assertions may or may not count (see `CallInfo.assertionsUnknown`). */
  assertionsUnknown: boolean;
  /** A subtest the body registers may or may not run (its options cannot be read): its body is not counted. */
  unreadSubtests: boolean;
  /** Calls whose result flows into what the body returns. */
  returned: Set<Invocation>;
  /**
   * The body awaits a project call and asserts only on locals it sets to constants after that (`await acquire();
   * values.push(1); expect(values)…`): it checks that the call settles, not anything the call returns.
   */
  progressOnly: boolean;
  /**
   * Calls whose behaviour an assertion observes other than through their result: a rendered component queried in
   * the document, or a project call a mock was handed to in a helper.
   */
  observed: Set<BodyAnalysis['calls'][number]>;
  /**
   * Calls whose code could reach what an assertion reads without being handed it (a mocked module it imports, a
   * global it reads, a global API it calls), with the routes: evidence that the link is possible, not that it is made.
   */
  reached: Map<BodyAnalysis['calls'][number], Set<string>>;
  /** Mocks (or objects holding mocks) declared outside the body that the body hands to project calls, by call. */
  handed: Map<Invocation, MockReference[]>;
  /** Variables holding mocks or objects holding mocks, with the part handed over, by the calls they are handed to. */
  mockHolders: Map<Invocation, MockReference[]>;
  /** An assertion of the body (or of a helper it calls) checks a Testing Library query of the document. */
  observesDocument: boolean;
  /** Calls whose output a returned object literal carries, by the properties carrying it; `null` is all of it. */
  returnedKeys: Map<Invocation, Set<string> | null>;
  /** The properties of a call's result that assertions read, by call (see `asserted`); `null` is all of it. */
  assertedKeys: Map<Invocation, Set<string> | null>;
  /**
   * Asserted calls read only through their render output: a pass-through wrapper is not credited with what the
   * test itself supplied as its children (`render(<Providers><button>Hi</button></Providers>).getByText('Hi')`).
   */
  outputOnly: Set<Invocation>;
}

/**
 * Calls, assertions and result flow in a test body or helper body. Values are followed through local and
 * enclosing (describe-level or module-level) variables of the same file, including `let` set in a hook.
 */
/**
 * What a call does without what it asserts: the project calls it runs, and nothing it checks (no helper assertions,
 * no assertion inside on a call's result, no observation of a mock or the page).
 */
function withoutAssertionCredit(info: CallInfo): CallInfo {
  const { observesDocument: _observes, ...rest } = info;

  return {
    ...rest,
    helperAsserts: false,
    targets: info.targets.map(({ observedBy: _observed, ...target }) => ({
      ...target,
      assertedInside: false,
    })),
  };
}

function analyzeBody(
  body: ts.Node,
  ctx: Ctx,
  contextAssertion: (node: ts.CallExpression) => boolean = () => false,
  setupRenders: Invocation[] = [],
  setupWrites: DocumentWrite[] = [],
  // A helper keeps the components it returns for its callers to judge; a test body has no caller to mount them.
  keepDeferred = true,
): BodyAnalysis {
  const { checker } = ctx;
  // Subtests known not to run, or whose options cannot be read, run nothing that counts, at any depth; a todo subtest
  // runs (Node reports it `# TODO`), but neither its assertions nor what its calls assert gate anything.
  const subtests = skippedSubtestBodies(body, checker);
  const notExecuted = (node: ts.Node) =>
    subtests.skipped.some((fn) => !subtests.todo.includes(fn) && contains(fn, node));
  const notGating = (node: ts.Node) => subtests.skipped.some((fn) => contains(fn, node));
  // Components rendered by shared setup that runs before the body (`beforeEach(() => render(<Dialog />))`).
  const setupEntries = new Set<BodyAnalysis['calls'][number]>();
  // Where an element made outside the body is mounted in it (`render(ui)`).
  const mountedAt = new Map<Invocation, number>();
  const source = body.getSourceFile();
  const calls: BodyAnalysis['calls'] = [];
  const recorded = new Set<Invocation>();
  const assertions: ts.CallExpression[] = [];
  const unresolvedImports = new Set<string>();
  let helperAsserts = false;
  let opaque = false;
  let assertionsUnknown = false;
  // Where a helper that asserts on a Testing Library query of the document is called.
  const documentChecks: number[] = [];
  const handed: BodyAnalysis['handed'] = new Map();
  // Variables holding mocks, or objects holding mocks, by the calls they were handed to.
  const mockHolders: BodyAnalysis['mockHolders'] = new Map();
  const record = (node: Invocation): boolean => {
    // Code in an `onClick={() => …}` handler of a DOM or third-party element runs only when an event fires.
    if (contains(body, node) && inUnfiredHandler(node, body, ctx)) return false;

    // In a subtest that does not run, however the call is reached (through an awaited value, a binding).
    if (notExecuted(node)) return false;
    const called = callInfo(node, ctx);
    // Called in a todo subtest: it runs, but what it asserts gates nothing.
    const info = notGating(node) ? withoutAssertionCredit(called) : called;

    if (!recorded.has(node)) {
      recorded.add(node);

      for (const target of info.targets) if (keepDeferred || !target.deferred) calls.push({ node, target });
      helperAsserts ||= info.helperAsserts;
      opaque ||= info.opaque;
      assertionsUnknown ||= info.assertionsUnknown === true;

      // A helper that asserts on the page observes what rendered before it was called; what it renders itself is
      // judged inside it, in its own order (`const before = screen.queryByText(…); render(…); expect(before)…`).
      if (info.observesDocument) documentChecks.push(node.getStart());
    }

    return info.targets.some((target) => keepDeferred || !target.deferred);
  };
  // `const ui = <Dialog />` holds the element's description, not what the component renders: reading `ui.props` reads
  // what the test wrote. The element still runs where it is mounted.
  const notDescriptor = (value: ts.Expression, sources: Invocation[]) =>
    sources.filter(
      (item) =>
        !(
          isJsxInvocation(item) &&
          jsxTop(ts.isJsxOpeningElement(item) ? item.parent : item, checker) === value
        ),
    );
  // Variables holding (something derived from) a project call's result, keyed by symbol so shadowing is respected.
  const localCalls = new Map<ts.Symbol, Invocation[]>();
  const outerDone = new Set<ts.Symbol>();
  const sourcesOf = (expressions: ts.Expression[]): Invocation[] => {
    const found = new Set<Invocation>();

    for (const expression of expressions) {
      // A function value is a helper; it is followed where it is called, not where it is defined.
      if (isFunctionLike(skipParens(expression))) continue;
      const direct = [expression, ...descendants(expression)].filter(
        (item): item is Invocation => isInvocation(item) && record(item),
      );

      for (const item of direct.length > 0 ? direct : trackedCalls(expression)) found.add(item);

      // `render(ui)` with `const ui = <Dialog />`: what the render returns comes from the element it mounts.
      for (const item of [expression, ...descendants(expression)])
        if (ts.isCallExpression(item))
          for (const argument of item.arguments) {
            const value = skipParens(argument);
            const initializer = ts.isIdentifier(value)
              ? variableInitializer(checker.getSymbolAtLocation(value)?.valueDeclaration)
              : undefined;

            if (!initializer || !isMounted(mountedExpression(value, ctx, 0))) continue;

            for (const element of [initializer, ...descendants(initializer)])
              if (
                isJsxInvocation(element) &&
                jsxTop(ts.isJsxOpeningElement(element) ? element.parent : element, checker) === initializer &&
                record(element)
              )
                found.add(element);
          }
    }

    return [...found];
  };
  const outerCalls = (symbol: ts.Symbol): void => {
    if (outerDone.has(symbol)) return;
    outerDone.add(symbol);
    const expressions: ts.Expression[] = [];

    for (const declaration of symbol.declarations ?? []) {
      if (!ts.isVariableDeclaration(declaration) || declaration.getSourceFile() !== source) continue;

      if (contains(body, declaration)) continue;

      if (declaration.initializer) expressions.push(declaration.initializer);
      else expressions.push(...assignmentsTo(symbol, source, checker));
    }
    // `const ui = <Dialog />` outside the body describes an element: it runs only where this body mounts it
    // (`render(ui)`), which records it there, not where another test does.
    let sources = sourcesOf(expressions.filter((expression) => !isElementDescription(expression, checker)));
    const declaration = symbol.valueDeclaration;

    // A mock made outside the body (`const onChange = vi.fn()`) and handed to project code in shared setup
    // (`beforeEach(() => { func = debounce(opts, onChange); })`) records what that call does with it.
    if (
      sources.length === 0 &&
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      declaration.getSourceFile() === source &&
      holdsMock(declaration, checker)
    )
      sources = invocationsGiven(declaration, checker).filter(
        (node) => !contains(body, node) && runsBefore(node, body) && record(node),
      );

    if (sources.length > 0) localCalls.set(symbol, sources);
  };
  const trackedCalls = (expression: ts.Node): Invocation[] => {
    const found = new Set<Invocation>();

    for (const item of [expression, ...descendants(expression)]) {
      if (!ts.isIdentifier(item)) continue;
      // `return { onChange }` hands back the variable, not a property of its own.
      const symbol = valueSymbol(item, checker);

      if (!symbol) continue;

      if (!localCalls.has(symbol)) outerCalls(symbol);

      for (const call of localCalls.get(symbol) ?? []) found.add(call);
    }

    return [...found];
  };
  const bind = (identifiers: ts.Identifier[], sources: Invocation[], merge = false) => {
    if (sources.length === 0) return;

    for (const identifier of identifiers) {
      const symbol = checker.getSymbolAtLocation(identifier);

      if (!symbol) continue;

      // Adding to a variable declared outside the body keeps what its declaration already carries.
      if (merge && !localCalls.has(symbol)) outerCalls(symbol);
      const previous = merge ? (localCalls.get(symbol) ?? []) : [];
      localCalls.set(symbol, [...new Set([...previous, ...sources])]);
    }
  };
  // Project code runs the callbacks it is given: what they write to is an output of that call. So is the
  // state of a local object after a project method ran on it (`client.complete(); client.cachedResponses`), or
  // after it was passed to project code (`deepMerge(target, source); target.x`), which may change it in place.
  const bindCallOutputs = (call: Invocation) => {
    const callee = skipParens(calleeOf(call));

    if (ts.isPropertyAccessExpression(callee)) {
      let receiver = skipParens(callee.expression);

      while (ts.isPropertyAccessExpression(receiver) || ts.isElementAccessExpression(receiver))
        receiver = skipParens(receiver.expression);
      const declaration = ts.isIdentifier(receiver)
        ? checker.getSymbolAtLocation(receiver)?.valueDeclaration
        : undefined;

      if (ts.isIdentifier(receiver) && declaration?.getSourceFile() === source)
        bind([receiver], [call], true);
    }
    const callbacks = new Set<ts.Node>();

    for (const [index, argument] of argumentsOf(call).entries()) {
      const value = skipParens(argument);

      if (
        ts.isIdentifier(value) &&
        passedByReference(value, checker) &&
        mayChangeArgument(call, index, checker)
      )
        if (checker.getSymbolAtLocation(value)?.valueDeclaration?.getSourceFile() === source)
          bind([value], [call], true);
    }

    // Callbacks the project function itself receives and may call: what it passes them is its output.
    const called = new Set<ts.Node>();
    const projectCalls =
      callInfo(call, ctx).targets.some((target) => target.ownArgs) ||
      projectReceiver(call, ctx) !== undefined;

    for (const [index, argument] of argumentsOf(call).entries()) {
      const receives = projectCalls && mayCallArgument(call, index, checker);

      for (const item of [argument, ...descendants(argument)]) {
        if (isFunctionLike(item) && handedOver(item, argument)) {
          callbacks.add(item);

          if (receives) called.add(item);
        }

        if (!ts.isIdentifier(item)) continue;
        const declaration = checker.getSymbolAtLocation(item)?.valueDeclaration;

        if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer)
          for (const inner of [declaration.initializer, ...descendants(declaration.initializer)])
            if (isFunctionLike(inner) && handedOver(inner, declaration.initializer)) {
              callbacks.add(inner);

              if (receives && handedOver(item, argument)) called.add(inner);
            }
      }
    }

    for (const callback of callbacks) bind(writtenOuterIdentifiers(callback, checker), [call], true);

    // A mock records how it is called wherever it sits in the arguments: in an options object
    // (`cloneDeep(src, { cloneObject })`) or wrapped by another call (`run(wrap(onDone))`).
    const holders = mockHoldersPassed(call, checker);

    for (const declaration of holders.mocks)
      if (declaration.getSourceFile() === source) bind(bindingIdentifiers(declaration.name), [call], true);

    // An object holding mocks (`render(<Dialog {...props} />)`) is not followed as a value: only an assertion on how
    // one of the mocks handed over was called checks the call (`expect(props.onSave).toHaveBeenCalled()`).
    for (const { declaration, path, except } of [
      ...holders.mocks.map((declaration) => ({ declaration, path: [] as string[], except: undefined })),
      ...holders.containers,
    ]) {
      if (declaration.getSourceFile() !== source) continue;

      for (const identifier of bindingIdentifiers(declaration.name)) {
        const symbol = checker.getSymbolAtLocation(identifier);

        if (!symbol) continue;
        const reference = { symbol, path, ...(except ? { except } : {}) };
        mockHolders.set(call, [...(mockHolders.get(call) ?? []), reference]);

        // A mock of an enclosing scope that a helper hands over (`const renderDialog = () => render(<Dialog
        // onSave={onSave} />)`) is checked where the helper is called, which this body's caller sees.
        if (!contains(body, declaration)) handed.set(call, [...(handed.get(call) ?? []), reference]);
      }
    }

    // `mapKeys(obj, (key) => { expect(key).toBe('a'); })` checks what mapKeys passes to the callback.
    for (const callback of called)
      if (isFunctionLike(callback))
        bind(
          callback.parameters.flatMap((parameter) => bindingIdentifiers(parameter.name)),
          [call],
        );
  };

  // The variable at the root of `a.b[c]`, when it is declared in this file.
  const localRoot = (expression: ts.Expression): ts.Identifier | undefined => {
    let current = skipParens(expression);

    while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current))
      current = skipParens(current.expression);

    if (!ts.isIdentifier(current)) return undefined;
    const declaration = checker.getSymbolAtLocation(current)?.valueDeclaration;

    return declaration?.getSourceFile() === source ? current : undefined;
  };

  for (const node of setupRenders) {
    if (recorded.has(node)) continue;
    recorded.add(node);

    for (const target of callInfo(node, ctx).targets)
      if (target.rendered) {
        const entry = { node, target };
        calls.push(entry);
        setupEntries.add(entry);
      }
    // What the setup render was handed (`render(<Dialog {...props} />)`) is checked as if handed here.
    bindCallOutputs(node);
  }

  // A callback whose whole body is one assertion (`() => assert(ok(x))`, `() => assert.equal(a, b)`): the call is the
  // body itself, which is not among its descendants.
  if (ts.isCallExpression(body) && (isExpectCall(body) || isAssertCall(body) || contextAssertion(body)))
    assertions.push(body);
  for (const node of descendants(body)) {
    if (notExecuted(node)) continue;

    if (ts.isTryStatement(node) && node.catchClause?.variableDeclaration)
      bind(
        bindingIdentifiers(node.catchClause.variableDeclaration.name),
        descendants(node.tryBlock).filter((item): item is Invocation => isInvocation(item) && record(item)),
      );

    if (ts.isVariableDeclaration(node) && node.initializer)
      bind(bindingIdentifiers(node.name), notDescriptor(node.initializer, sourcesOf([node.initializer])));

    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    )
      bind([node.left], notDescriptor(node.right, sourcesOf([node.right])));

    // Storing a project result in a local (`Circle.prototype = create(...)`, `actual.push(parse(x))`) makes the
    // local carry it.
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      (ts.isPropertyAccessExpression(node.left) || ts.isElementAccessExpression(node.left))
    ) {
      const local = localRoot(node.left);

      if (local) bind([local], sourcesOf([node.right]), true);
    }

    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const local = localRoot(node.expression.expression);

      if (local) bind([local], sourcesOf([...node.arguments]), true);
    }

    if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer))
      bind(
        node.initializer.declarations.flatMap((declaration) => bindingIdentifiers(declaration.name)),
        sourcesOf([node.expression]),
      );

    // `acquire().then(() => { values.push(3); })`: a continuation runs with the result of the call it follows,
    // so what it writes and the value it receives are outputs of that call.
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      CONTINUATIONS.has(node.expression.name.text)
    ) {
      const sources = sourcesOf([node.expression.expression]);

      for (const argument of sources.length > 0 ? node.arguments : []) {
        const continuation = skipParens(argument);

        if (!isFunctionLike(continuation)) continue;
        bind(writtenOuterIdentifiers(continuation, checker), sources, true);
        bind(
          continuation.parameters.flatMap((parameter) => bindingIdentifiers(parameter.name)),
          sources,
        );
      }
    }

    // JSX rendered with a JSX runtime of the project (`/** @jsxImportSource ./ */`) calls project code that the
    // element syntax does not show.
    if (
      (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) &&
      projectJsxRuntime(source)
    )
      opaque = true;

    if (!isInvocation(node)) continue;

    // `render(ui)` with `const ui = <Dialog />` made outside the body mounts that element here.
    if (ts.isCallExpression(node))
      for (const argument of node.arguments) {
        const value = skipParens(argument);
        const initializer = ts.isIdentifier(value)
          ? variableInitializer(checker.getSymbolAtLocation(value)?.valueDeclaration)
          : undefined;

        if (!initializer || contains(body, initializer) || !isMounted(mountedExpression(value, ctx, 0)))
          continue;

        for (const element of [initializer, ...descendants(initializer)])
          if (
            isJsxInvocation(element) &&
            jsxTop(ts.isJsxOpeningElement(element) ? element.parent : element, checker) === initializer &&
            record(element)
          ) {
            bindCallOutputs(element);
            mountedAt.set(
              element,
              Math.min(mountedAt.get(element) ?? Number.POSITIVE_INFINITY, node.getStart()),
            );
          }
      }

    if (record(node)) bindCallOutputs(node);
    else {
      const specifier = unresolvedImportOf(calleeOf(node), ctx);

      if (specifier !== undefined) unresolvedImports.add(specifier);
    }

    if (
      !notGating(node) &&
      ts.isCallExpression(node) &&
      (isExpectCall(node) || isAssertCall(node) || contextAssertion(node))
    )
      assertions.push(node);
  }
  // What a helper returns may come from enclosing variables, e.g. `const of = (n) => candidates.filter(...)`.
  const returned = new Set(
    sourcesOf(ts.isBlock(body) ? returnedExpressions(body) : ts.isExpression(body) ? [body] : []),
  );
  const asserted = new Set<Invocation>();
  const assertedKeys: BodyAnalysis['assertedKeys'] = new Map();
  // Asserted calls read through their render output (queries, container), and through anything else.
  const outputReads = new Set<Invocation>();
  const otherReads = new Set<Invocation>();
  const mergeKeys = (
    map: Map<Invocation, Set<string> | null>,
    call: Invocation,
    keys: Set<string> | null,
  ) => {
    const previous = map.get(call);

    if (previous === null || keys === null) map.set(call, null);
    else map.set(call, new Set([...(previous ?? []), ...keys]));
  };
  // The properties of `call`'s result that `value` reads: `setup().used`, `const { used } = setup()`, or `r.used`
  // with `const r = setup()`. `null` when it reads the whole result or the path is not that plain.
  const keysRead = (value: ts.Node, call: Invocation): Set<string> | null => {
    if (value === call || contains(value, call)) {
      let current: ts.Node = call;

      while (
        ts.isParenthesizedExpression(current.parent) ||
        ts.isAwaitExpression(current.parent) ||
        ts.isNonNullExpression(current.parent)
      )
        current = current.parent;
      const parent = current.parent;
      const name =
        (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
        parent.expression === current
          ? memberName(parent)
          : undefined;

      return name === undefined ? null : new Set([name]);
    }
    const keys = new Set<string>();

    for (const item of [value, ...descendants(value)]) {
      if (!ts.isIdentifier(item)) continue;
      const symbol = valueSymbol(item, checker);

      if (!symbol || !(localCalls.get(symbol) ?? []).includes(call)) continue;
      const declaration = symbol.valueDeclaration;
      const initializer = variableInitializer(declaration);

      // Only a local set straight from the call names a property of its result.
      if (!initializer || !(initializer === call || contains(initializer, call))) return null;

      if (declaration && ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent)) {
        const property = declaration.propertyName ?? declaration.name;

        if (
          declaration.dotDotDotToken ||
          !ts.isIdentifier(property) ||
          declaration.parent.parent !== initializer.parent
        )
          return null;
        keys.add(property.text);
      } else {
        const [first] = memberPath(item);

        if (first === undefined) return null;
        keys.add(first);
      }
    }

    return keys.size > 0 ? keys : null;
  };

  // Mocks the body calls itself (`onSave(); expect(onSave).toHaveBeenCalled()`): a call count on them may count the
  // test's own calls, so it is not taken as checking project code.
  const selfCalled: MockReference[] = [];

  for (const node of descendants(body))
    if (ts.isCallExpression(node) && !inNestedFunction(node, body)) {
      const reference = mockReference(node.expression, checker);

      if (reference) selfCalled.push(reference);
    }
  // Content the test puts there itself (`document.body.innerHTML = …`, `document.body.appendChild(node)`) may be what
  // any later read of the page finds; other writes (`document.body.className = 'dark'`) only that member.
  // Writes of shared setup that runs before the body (`beforeEach(() => { document.body.innerHTML = … })`) come first.
  const documentWrites: DocumentWrite[] = [...setupWrites];

  for (const node of descendants(body)) {
    // A write in a function that never runs (`const reset = () => { document.body.innerHTML = ''; }`) writes nothing.
    if (!writeRuns(node, body, checker)) continue;
    const write = documentWriteOf(node, body, checker);

    // A write in a local function happens where the function is called (`render(…); expect(…); reset();`).
    if (write)
      documentWrites.push(
        inNestedFunction(node, body) ? { ...write, end: invokedAt(node, body, checker) } : write,
      );

    // A helper of the file written outside the body (`function writePage() { document.body.innerHTML = … }`) writes
    // where the body calls it.
    if (ts.isCallExpression(node) && ts.isIdentifier(skipParens(node.expression))) {
      const fn = localFunction(skipParens(node.expression), checker);

      if (fn && isFunctionLike(fn) && fn.body && !contains(body, fn)) {
        const at = inNestedFunction(node, body) ? invokedAt(node, body, checker) : node.getStart();

        for (const inner of descendants(fn.body)) {
          const helperWrite = !inNestedFunction(inner, fn.body)
            ? documentWriteOf(inner, fn.body, checker)
            : undefined;

          if (helperWrite) documentWrites.push({ ...helperWrite, end: at });
        }
      }
    }
  }

  // Where an assertion runs: its end, or where the local function or callback holding it is called.
  const observationAt = (assertion: ts.CallExpression) =>
    inNestedFunction(assertion, body) ? invokedAt(assertion, body, checker) : assertion.getEnd();
  const setupNodes = () => new Set([...setupEntries].map((entry) => entry.node));
  // Where a call of the body runs: setup first, an element where the call that mounts it runs (`const ui = <Dialog
  // />; …; render(ui)`), code in a local function where that is called, anything else where it is written. Code
  // outside the body runs before it. Not found: never.
  const executedAt = (node: Invocation): number => {
    if (setupNodes().has(node)) return Number.NEGATIVE_INFINITY;
    const outside = mountedAt.get(node);

    if (outside !== undefined) return outside;

    if (!contains(body, node)) return Number.NEGATIVE_INFINITY;
    const invoked = invokedAt(node, body, checker);

    if (invoked !== node.getStart()) return invoked;

    if (!isJsxInvocation(node)) return node.getStart();
    const top = jsxTop(ts.isJsxOpeningElement(node) ? node.parent : node, checker);
    const holder = top.parent;

    if (!ts.isVariableDeclaration(holder) || holder.initializer !== top || !ts.isIdentifier(holder.name))
      return node.getStart();
    const symbol = checker.getSymbolAtLocation(holder.name);
    const mounts = (symbol ? referencesOf(symbol, source, checker) : [])
      .filter(
        (item) => item !== holder.name && contains(body, item) && isMounted(mountedExpression(item, ctx, 0)),
      )
      .map((item) => item.getStart());

    return mounts.length > 0 ? Math.min(...mounts) : Number.POSITIVE_INFINITY;
  };
  const reaches = new Map(
    assertions.map(
      (assertion) =>
        [assertion, assertionReach(assertion, checker, documentWrites, observationAt(assertion))] as const,
    ),
  );
  // Reading such a mock's calls, through a matcher (`toHaveBeenCalled`) or its state (`onSave.mock.calls`), may
  // read the test's own calls: what it says about the calls it was handed to is left out, and nothing else.
  const isSelfCalled = (root: MockReference) =>
    selfCalled.some(
      (called) => called.symbol === root.symbol && called.path.join('.') === root.path.join('.'),
    );
  const selfCalledEvidence = (assertion: ts.CallExpression): Set<Invocation> =>
    new Set(
      (reaches.get(assertion)?.mockRoots ?? [])
        .filter(isSelfCalled)
        .flatMap((root) => trackedCalls(root.identifier)),
    );

  // Whether a call's render result is Testing Library's (`render`, a render helper), whose `debug`, `unmount` and
  // uncalled queries are API. Other renderers' results (Enzyme's `debug()`, `html()`, `find()`) are output.
  const testingLibraryResult = (call: Invocation): boolean => {
    if (!isJsxInvocation(call)) return true;
    const top = jsxTop(ts.isJsxOpeningElement(call) ? call.parent : call, checker);
    const mount = top.parent;

    if (!ts.isCallExpression(mount) || !mount.arguments.includes(top as ts.Expression)) return true;
    const callee = skipParens(mount.expression);
    const name = ts.isIdentifier(callee)
      ? importedName(callee, checker)
      : ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : undefined;

    return name === undefined || !(STRING_RENDERING_FUNCTIONS.has(name) || name in AMBIGUOUS_RENDERERS);
  };

  // Whether a query read at `position` may find content the test itself put into the page before it.
  const queryAfterWrite = (member: string | undefined, position: number) =>
    member !== undefined &&
    DOCUMENT_QUERY.test(member) &&
    documentWrites.some(
      (write) => write.content && write.end < position && !(write.empty && TEXT_QUERY.test(member)),
    );

  // Either side of a comparison counts: `expect(['a', 'b']).toContain(result.status)` checks the result.
  for (const assertion of assertions) {
    const excluded = selfCalledEvidence(assertion);
    const runsSubject = runsCallback(assertion);

    for (const value of comparedValues(assertion)) {
      // A call whose result is a render result: an element mounted into the page, or a helper call that renders.
      const rendersOutput = (call: Invocation) =>
        isJsxInvocation(call) || calls.some((entry) => entry.node === call && entry.target.rendered === true);
      // Only what the assertion evaluates: code in a function it never runs (`expect(() => onSave.mock.calls)`)
      // reads nothing.
      const evaluated = (node: ts.Node) => runsWithin(node, value, assertion);

      for (const identifier of [value, ...descendants(value)].filter(ts.isIdentifier).filter(evaluated))
        for (const call of trackedCalls(identifier)) {
          if (excluded.has(call)) continue;

          // A call that runs after the assertion (`expect(cb).not.toHaveBeenCalled(); render(<Dialog onSave={cb}
          // />)`) is not what it checked.
          if (executedAt(call) > observationAt(assertion)) continue;

          // Of what a render returns, only output counts: the container, or a query that runs.
          if (rendersOutput(call) && testingLibraryResult(call) && !renderOutputRead(identifier, checker))
            continue;

          // A query of a render result searches the whole page, which may hold what the test wrote there itself.
          if (
            rendersOutput(call) &&
            calls.some((entry) => entry.node === call && entry.target.rendered === true) &&
            queryAfterWrite(renderMember(identifier, checker), identifier.getStart())
          )
            continue;
          asserted.add(call);
          mergeKeys(assertedKeys, call, keysRead(value, call));
          // Read from the render result itself (`const { getByText } = render(…)`), not from a mock handed to it.
          const initializer = variableInitializer(valueSymbol(identifier, checker)?.valueDeclaration);
          const fromResult =
            rendersOutput(call) &&
            initializer !== undefined &&
            (initializer === call || contains(initializer, call));
          (fromResult ? outputReads : otherReads).add(call);
        }

      for (const { node } of calls)
        if (
          contains(value, node) &&
          evaluated(node) &&
          !excluded.has(node) &&
          // `expect(render(<Dialog />).unmount)` reads the render's API, not its output.
          !(rendersOutput(node) && testingLibraryResult(node) && !inlineOutputRead(node, checker))
        ) {
          asserted.add(node);
          mergeKeys(assertedKeys, node, keysRead(value, node));
          (rendersOutput(node) ? outputReads : otherReads).add(node);
        }

      // `const block = () => parse(x); expect(block).toThrow()`: a throw matcher runs the local function, so what
      // it calls is checked as if written inline. Other matchers only compare the function as a value.
      const local = runsSubject ? localFunction(skipParens(value), checker) : undefined;

      if (local) for (const { node } of calls) if (contains(local, node)) asserted.add(node);
    }
  }
  // `const before = Date.now(); await sleep(1000); const after = Date.now(); expect(after - before)…`: an
  // assertion comparing clock readings taken before and after awaiting a project call checks how long it took.
  const clocks = new Map<ts.Symbol, number>();

  for (const node of descendants(body))
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      isClockReading(node.initializer) &&
      !inNestedFunction(node, body)
    ) {
      const symbol = checker.getSymbolAtLocation(node.name);

      if (symbol) clocks.set(symbol, node.getEnd());
    }
  const awaited = descendants(body).filter(
    (node): node is ts.AwaitExpression => ts.isAwaitExpression(node) && !inNestedFunction(node, body),
  );

  for (const value of clocks.size >= 2 ? assertions.map(comparedValues) : []) {
    const readings = value
      .flatMap((expression) => [expression, ...descendants(expression)])
      .filter(ts.isIdentifier)
      .map((identifier) => clocks.get(checker.getSymbolAtLocation(identifier) as ts.Symbol))
      .filter((position): position is number => position !== undefined);
    const first = Math.min(...readings);
    const last = Math.max(...readings);

    for (const node of awaited)
      if (first < node.getStart() && node.getEnd() < last)
        for (const call of sourcesOf([node.expression])) asserted.add(call);
  }
  // A value passed to a test helper that asserts on that parameter is asserted too. The helper is resolved
  // through the checker, so a shadowing local of the same name is not mistaken for it, and an imported helper
  // (through any re-exports) is looked up in the file that declares it.
  for (const node of descendants(body)) {
    if (notGating(node) || !ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) continue;
    let symbol = checker.getSymbolAtLocation(node.expression);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const positions = (symbol?.declarations ?? [])
      .filter((declaration) => isTestCodeFile(declaration.getSourceFile(), ctx))
      .map((declaration) => assertingHelpers(declaration.getSourceFile()).get(declaration))
      .find(Boolean);
    for (const index of positions ?? []) {
      const argument = node.arguments[index];
      if (!argument) continue;
      for (const call of trackedCalls(argument)) asserted.add(call);
      for (const { node: call } of calls) if (contains(argument, call)) asserted.add(call);
    }
  }
  // A rendered component is observed by a Testing Library query of the document after it rendered
  // (`render(<Dialog />); expect(screen.getByText('Save'))…`), and a project call that a helper handed a mock to is
  // observed by an assertion on that mock (`renderDialog(); expect(onSave).toHaveBeenCalled()`).
  const observed: BodyAnalysis['observed'] = new Set();
  const reachedBy: BodyAnalysis['reached'] = new Map();
  const noteReached = (entry: BodyAnalysis['calls'][number], label: string) => {
    const labels = reachedBy.get(entry) ?? new Set<string>();
    labels.add(label);
    reachedBy.set(entry, labels);
  };
  // What the test itself, or a helper of the test code it calls, uses: then it may have made the calls or writes.
  let testReach: Reach | undefined;
  const testUses = (route: Route): boolean => {
    testReach ??= testSideReach(body, ctx);

    return routeReached(route, testReach);
  };

  // `document.body.className = 'dark'`: what the test writes to the page itself is not what a component rendered.
  for (const assertion of assertions) {
    const reached = reaches.get(assertion) as ReturnType<typeof assertionReach>;

    // Where the page was read: a query kept in a local before the render (`const before = screen.queryByText('x');
    // render(<Dialog />); expect(before)…`) did not see what rendered after it.
    documentChecks.push(...reached.documentReads);

    for (const root of reached.mockRoots) {
      if (isSelfCalled(root)) continue;
      const results = new Set(trackedCalls(root.identifier));

      for (const entry of calls)
        if (
          // The mock is read after it was handed over, as a page read must come after the render.
          executedAt(entry.node) <= root.at &&
          (entry.target.observedBy?.some((given) => covers(given, root)) ||
            mockHolders.get(entry.node)?.some((given) => covers(given, root)) ||
            (entry.target.returnsMocks &&
              results.has(entry.node) &&
              keysMatch(keysRead(root.identifier, entry.node), entry.target)))
        )
          observed.add(entry);
      // How project code could reach the mock without being handed it: through a module the file mocks or a global
      // (see `mockRoutes`). That it can is not that the assertion checks what it did, so it is recorded apart.
      const routes = mockRoutes(root, ctx).filter((route) => !testUses(route));

      if (routes.length === 0) continue;

      for (const entry of calls) {
        if (observed.has(entry) || executedAt(entry.node) > root.at) continue;
        const reach = projectReach(entry.target.symbol, ctx);

        const at = executedAt(entry.node);

        for (const route of routes)
          if (
            routeReached(route, reach) &&
            // The mock must be handed over before the call runs, by code that runs: setup counts as before.
            (route.handOffs === undefined ||
              route.handOffs.some((node) => {
                const handed = handOffAt(node, body, checker);

                return (
                  handed < at || (handed === Number.NEGATIVE_INFINITY && at === Number.NEGATIVE_INFINITY)
                );
              }))
          )
            noteReached(entry, route.label);
      }
    }
  }

  for (const entry of calls)
    if (
      entry.target.rendered &&
      !entry.target.passThrough &&
      documentChecks.some((position) => executedAt(entry.node) < position)
    )
      observed.add(entry);

  // A read of the page after a project call whose code reads the global `document` may read what that call wrote
  // (`applyTheme('dark'); expect(document.documentElement.dataset.theme)…`). Recorded apart, as above; not when the
  // test or a helper it calls uses `document` itself, which may have written what is read.
  if (documentChecks.length > 0 && !testUses({ kind: 'global', name: 'document', label: '' }))
    for (const entry of calls)
      if (
        !observed.has(entry) &&
        !entry.target.rendered &&
        !entry.target.deferred &&
        documentChecks.some((position) => executedAt(entry.node) < position) &&
        projectReach(entry.target.symbol, ctx).globals.has('document')
      )
        noteReached(entry, 'the page, through the global document');
  const awaitedProject = awaited.filter((node) => sourcesOf([node.expression]).length > 0);
  const checks = assertions.filter(
    (assertion) => !isAssertionCountCall(assertion) && !isTypeLevelAssertion(assertion),
  );
  const progressOnly =
    asserted.size === 0 &&
    awaitedProject.length > 0 &&
    checks.length > 0 &&
    recordsProgress(checks, body, Math.min(...awaitedProject.map((node) => node.getEnd())), checker);

  // What each returned property carries: the calls its value comes from and the calls handed the mocks it holds.
  const returnedKeys: BodyAnalysis['returnedKeys'] = new Map();
  const noteReturned = (expression: ts.Expression, key: string | null) => {
    const carried = new Set(sourcesOf([expression]));

    for (const item of [expression, ...descendants(expression)]) {
      if (!ts.isIdentifier(item)) continue;
      const symbol = valueSymbol(item, checker);

      for (const [call, given] of mockHolders)
        if (given.some((reference) => reference.symbol === symbol)) carried.add(call);
    }

    for (const call of carried) mergeKeys(returnedKeys, call, key === null ? null : new Set([key]));
  };

  for (const expression of ts.isBlock(body)
    ? returnedExpressions(body)
    : ts.isExpression(body)
      ? [body]
      : []) {
    const value = skipParens(expression);

    if (!ts.isObjectLiteralExpression(value)) {
      noteReturned(expression, null);
      continue;
    }

    for (const property of value.properties) {
      const name =
        property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
          ? property.name.text
          : null;

      if (ts.isPropertyAssignment(property)) noteReturned(property.initializer, name);
      else if (ts.isShorthandPropertyAssignment(property)) noteReturned(property.name, property.name.text);
      else if (ts.isSpreadAssignment(property)) noteReturned(property.expression, null);
    }
  }

  return {
    outputOnly: new Set([...outputReads].filter((call) => !otherReads.has(call))),
    returnedKeys,
    assertedKeys,
    calls,
    assertions,
    asserted,
    unresolvedImports,
    helperAsserts,
    opaque,
    assertionsUnknown,
    unreadSubtests: subtests.unread,
    returned,
    progressOnly,
    observed,
    reached: reachedBy,
    handed,
    mockHolders,
    observesDocument: documentChecks.length > 0,
  };
}

/** Matchers that check how a mock was called or what it returned. */
const MOCK_MATCHER =
  /^(?:toHaveBeenCalled|toBeCalled|toHaveBeenLastCalledWith|toHaveBeenNthCalledWith|lastCalledWith|nthCalledWith|toHaveReturned|toReturn|toHaveLastReturned|toHaveNthReturned)/;

/**
 * What an assertion reads, through local variables of its file: where it reads the rendered page through a Testing
 * Library query or the global `document` (`const button = screen.getByRole('button'); expect(button)…`), and the
 * mocks whose calls it checks (`expect(props.onSave).toHaveBeenCalled()`, `const calls = onSave.mock.calls`).
 * A read kept in a local happens where the local is set, unless it sits in a function, which runs when called.
 * Reads of what the test wrote to the page itself (`documentWrites`, before the read) do not count.
 */
function assertionReach(
  assertion: ts.CallExpression,
  checker: ts.TypeChecker,
  documentWrites: DocumentWrite[] = [],
  // Where the assertion runs: its end, or where the local function or callback holding it is called.
  assertionAt = assertion.getEnd(),
): { documentReads: number[]; mockRoots: (MockReference & { identifier: ts.Identifier; at: number })[] } {
  const seen = new Set<ts.Symbol>();
  const mockRoots: (MockReference & { identifier: ts.Identifier; at: number })[] = [];
  const documentReads: number[] = [];
  // `const onSave = props.onSave; expect(onSave)…` reads the mock of `props`.
  const addRoot = (expression: ts.Expression, below: string[], depth: number, at = assertionAt) => {
    const path: string[] = [];
    let current = skipParens(expression);

    while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
      const name = memberName(current);

      // A computed member (`mocks[key]`) could be any of them: only the whole object covers it.
      if (name === undefined) path.length = 0;
      else path.unshift(name);
      current = skipParens(current.expression);
    }

    if (!ts.isIdentifier(current)) return;
    const symbol = valueSymbol(current, checker);

    if (!symbol) return;
    mockRoots.push({ identifier: current, symbol, path: [...path, ...below], at });
    const declaration = symbol.valueDeclaration;
    const initializer = variableInitializer(declaration);
    // `const { onSave } = props` reads `props.onSave`.
    const property =
      declaration && ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent)
        ? (declaration.propertyName ?? declaration.name)
        : undefined;
    const member = property && ts.isIdentifier(property) ? [property.text] : [];

    if (initializer && depth < 5 && initializer.getSourceFile() === assertion.getSourceFile())
      addRoot(initializer, [...member, ...path, ...below], depth + 1, at);
  };
  // Local functions the compared values call (`const read = () => screen.getByText('x'); expect(read())`).
  const executed = new Set<ts.Node>();
  // Local functions whose body is followed from a call in the compared values.
  const positioned = new Set<ts.Node>();
  const visit = (node: ts.Node, depth: number, position: number) => {
    for (const item of [node, ...descendants(node)]) {
      const caller =
        ts.isIdentifier(item) && ts.isCallExpression(item.parent) && item.parent.expression === item;
      // Every function between it and the compared value must run (`expect(() => [1].map(() => query()))` runs
      // nothing, though `map` would run its callback).
      const runs = item === node || runsWithin(item, node, assertion, executed);

      // A call in a function the assertion never runs (`expect(() => query())`) runs nothing.
      if (caller && runs) {
        const fn = localFunction(item as ts.Identifier, checker);

        if (fn) executed.add(fn);

        // A called local function reads the page where it is called (`const before = query(); render(…)`): its body
        // is followed from that call, not from where it is written.
        if (fn && isFunctionLike(fn) && fn.body && !positioned.has(fn) && depth < 20) {
          positioned.add(fn);
          const owner = item === node ? undefined : enclosingFunction(item, node);
          visit(fn.body, depth + 1, owner ? assertionAt : position);
        }
      }

      if ((ts.isCallExpression(item) && isDocumentQuery(item, checker)) || isDocumentRead(item, checker)) {
        const fn = item === node ? undefined : enclosingFunction(item, node);

        // Followed from the call that runs it, with that call's position.
        if (fn && positioned.has(fn)) continue;

        // A query in a function reads the page only when that function runs (`expect(() => screen.getByText('x'))`
        // compares a function and runs nothing).
        if (!runs) continue;
        const at = fn ? assertionAt : position;
        const chain = documentChain(item as ts.Expression, checker, true);
        const written = documentWrites.some(
          (write) =>
            write.end < at &&
            ((write.content && !(write.empty && isTextQuery(item))) ||
              (chain !== undefined && (chain === write.chain || chain.startsWith(`${write.chain}.`)))),
        );

        if (!written) documentReads.push(at);
      }

      if (ts.isPropertyAccessExpression(item) && item.name.text === 'mock') {
        const fn = item === node ? undefined : enclosingFunction(item, node);

        // Like a page query, a mock read in a function counts only when that function runs.
        // Read where the reading code runs (`const before = cb.mock.calls.length` before a render reads nothing of it).
        if (!fn || runs) addRoot(item.expression, [], 0, fn ? assertionAt : position);
      }

      if (!ts.isIdentifier(item)) continue;
      // A name in a function the assertion never runs (`expect(() => value)`) is not read.
      if (!runs) continue;
      const symbol = valueSymbol(item, checker);

      if (!symbol || seen.has(symbol)) continue;
      seen.add(symbol);
      const initializer = variableInitializer(symbol.valueDeclaration);

      if (initializer && depth < 20 && initializer.getSourceFile() === node.getSourceFile()) {
        // `const body = document.body` holds the live element: it is read where the name is used. A value captured
        // from the page (`const before = screen.queryByText('x')`, `document.body.textContent`) is read where set.
        const chain = documentChain(initializer, checker);
        const live = chain === 'document.body' || chain === 'document.documentElement';
        const usedAt = item === node || !enclosingFunction(item, node) ? position : assertionAt;

        visit(initializer, depth + 1, live ? usedAt : initializer.getEnd());
      }
    }
  };

  for (const value of comparedValues(assertion)) visit(value, 0, assertionAt);
  const subject = assertion.arguments[0];

  if (
    subject &&
    !isFunctionLike(skipParens(subject)) &&
    isExpectCall(assertion) &&
    matcherNames(assertion, true).some((name) => MOCK_MATCHER.test(name))
  )
    addRoot(subject, [], 0);

  return { documentReads, mockRoots };
}

/**
 * Whether evaluating `root` in an assertion runs `node`: every function between them is run (see `runsFunction`):
 * `expect([1, 2].map((n) => compute(n)))` runs `compute`, `expect(() => onSave.mock.calls)` runs nothing.
 */
function runsWithin(
  node: ts.Node,
  root: ts.Node,
  assertion: ts.CallExpression,
  executed: Set<ts.Node> = new Set(),
): boolean {
  for (let current: ts.Node | undefined = node; current; current = current.parent) {
    if (isFunctionLike(current) && !runsFunction(current, assertion, executed)) return false;

    if (current === root) return true;
  }

  return true;
}

/** Members of a render result that are its API, not its output: comparing them checks nothing rendered. */
const RENDER_API = new Set(['unmount', 'rerender', 'debug']);

/**
 * Whether reading `identifier` reads a render result's output: `container`, `baseElement`, the result itself (or a
 * member not known as API), and queries (`getByText`, `asFragment`) only when called.
 */
/** The member of a render result a local reads (see `renderOutputRead`), if any. */
function renderMember(identifier: ts.Identifier, checker: ts.TypeChecker): string | undefined {
  const declaration = checker.getSymbolAtLocation(identifier)?.valueDeclaration;
  const destructured =
    declaration && ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent)
      ? (declaration.propertyName ?? declaration.name)
      : undefined;

  return destructured && ts.isIdentifier(destructured) ? destructured.text : memberPath(identifier)[0];
}

/**
 * Whether an inline render call is read for its output: `render(<Dialog />).container` and called queries are,
 * `render(<Dialog />).unmount` or an uncalled `render(<Dialog />).getByText` are not.
 */
function inlineOutputRead(node: Invocation, checker: ts.TypeChecker): boolean {
  let current: ts.Node = isJsxInvocation(node)
    ? jsxTop(ts.isJsxOpeningElement(node) ? node.parent : node, checker)
    : node;

  if (isJsxInvocation(node) && (ts.isCallExpression(current.parent) || ts.isNewExpression(current.parent)))
    current = current.parent;

  while (ts.isParenthesizedExpression(current.parent) || ts.isAwaitExpression(current.parent))
    current = current.parent;
  const access = current.parent;

  if (!ts.isPropertyAccessExpression(access) || access.expression !== current) return true;
  const member = access.name.text;

  if (RENDER_API.has(member)) return false;

  if (DOCUMENT_QUERY.test(member) || member === 'asFragment')
    return ts.isCallExpression(access.parent) && access.parent.expression === access;

  return true;
}

function renderOutputRead(identifier: ts.Identifier, checker: ts.TypeChecker): boolean {
  // The member a local stands for: destructured (`const { unmount } = render(…)`), or through an alias of one
  // (`const saved = unmount`, `const saved = view.unmount`).
  const memberOf = (name: ts.Identifier, depth: number): string | undefined => {
    const declaration = checker.getSymbolAtLocation(name)?.valueDeclaration;

    if (declaration && ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent)) {
      const property = declaration.propertyName ?? declaration.name;

      return ts.isIdentifier(property) ? property.text : undefined;
    }
    const initializer =
      declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
    const value = initializer && skipParens(initializer);

    if (!value || depth > 5) return undefined;

    if (ts.isIdentifier(value)) return memberOf(value, depth + 1);

    return ts.isPropertyAccessExpression(value) ? value.name.text : undefined;
  };
  const destructured = memberOf(identifier, 0);
  const member = destructured ?? memberPath(identifier)[0];

  if (member === undefined) return true;

  if (RENDER_API.has(member)) return false;

  if (DOCUMENT_QUERY.test(member) || member === 'asFragment') {
    // The value read: the identifier itself when destructured, `result.getByText` otherwise.
    const read: ts.Node = destructured ? identifier : identifier.parent;

    return ts.isCallExpression(read.parent) && read.parent.expression === read;
  }

  return true;
}

/**
 * Where code in a body runs: where it is written, or, inside functions nested in the body, where the outermost of
 * them is called (by name, as a callback, or where written). A local function nothing in the body calls never runs.
 */
function invokedAt(node: ts.Node, body: ts.Node, checker: ts.TypeChecker): number {
  let position = node.getStart();

  for (let current = node.parent; current && current !== body; current = current.parent) {
    if (!isFunctionLike(current)) continue;
    let fn: ts.Node = current;

    while (ts.isParenthesizedExpression(fn.parent)) fn = fn.parent;
    const parent = fn.parent;

    if (
      (ts.isCallExpression(parent) || ts.isNewExpression(parent)) &&
      (parent.expression === fn || parent.arguments?.includes(fn as ts.Expression))
    ) {
      position = parent.getStart();
      continue;
    }
    const name = ts.isFunctionDeclaration(current)
      ? current.name
      : ts.isVariableDeclaration(parent) && parent.initializer === fn && ts.isIdentifier(parent.name)
        ? parent.name
        : undefined;
    const symbol = name && checker.getSymbolAtLocation(name);
    const calls = (symbol ? referencesOf(symbol, body.getSourceFile(), checker) : [])
      .filter(
        (item) =>
          item !== name &&
          contains(body, item) &&
          ts.isCallExpression(item.parent) &&
          item.parent.expression === item,
      )
      .map((item) => item.getStart());

    position = calls.length > 0 ? Math.min(...calls) : Number.POSITIVE_INFINITY;
  }

  return position;
}

/** The innermost function between `node` and `root` that encloses `node`, if any. */
function enclosingFunction(node: ts.Node, root: ts.Node): ts.Node | undefined {
  for (let current = node.parent; current && current !== root; current = current.parent)
    if (isFunctionLike(current)) return current;

  return isFunctionLike(root) ? root : undefined;
}

/**
 * Whether an assertion runs a function: it is called where it is written or by a compared value (`executed`), or
 * given to a call that may run it (`waitFor`, `act`, `then`, `map`, `filter`, any other callback). A function that is
 * itself a compared value, the subject of `expect` or an argument of a matcher, is only compared and does not run,
 * except as the subject of a throw matcher.
 */
function runsFunction(fn: ts.Node, assertion: ts.CallExpression, executed: Set<ts.Node>): boolean {
  if (executed.has(fn)) return true;
  let current: ts.Node = fn;

  while (ts.isParenthesizedExpression(current.parent)) current = current.parent;
  const parent = current.parent;

  if (ts.isCallExpression(parent) && parent.expression === current) return true;

  if (parent === assertion && assertion.arguments.includes(current as ts.Expression))
    return runsCallback(assertion);

  // `assert.throws.apply(null, [() => parse(-1), /bad/])`: the elements of the argument list `.apply` passes.
  if (
    ts.isArrayLiteralExpression(parent) &&
    skipParens(assertion.arguments[1] ?? assertion) === parent &&
    nodeAssertCall(assertion)?.via === 'apply'
  )
    return runsCallback(assertion);

  if (
    (ts.isCallExpression(parent) || ts.isNewExpression(parent)) &&
    parent.arguments?.includes(current as ts.Expression)
  ) {
    // `expect(x).toEqual(() => …)`: a matcher argument is compared, not run; a predicate matcher runs it
    // (`expect(x).to.satisfy((v) => …)`, jest-extended's `toSatisfy`).
    if (ts.isCallExpression(parent) && isAssertionChainCall(parent))
      return (
        ts.isPropertyAccessExpression(parent.expression) &&
        PREDICATE_MATCHERS.has(parent.expression.name.text)
      );

    return true;
  }

  return false;
}

/**
 * The argument an assertion that runs a function actually runs, at the position its invocation form gives: the
 * subject of `expect(fn).toThrow()`, the first argument of `assert.throws(fn, validator)`, the second of
 * `assert.throws.call(thisArg, fn)`, the first element of `assert.throws.apply(thisArg, [fn])`. A validator or
 * predicate (run only when the function throws), a `this` argument or anything else is not. Undefined when the
 * assertion runs nothing or the position cannot be read.
 */
function runCallbackArgument(assertion: ts.CallExpression): ts.Expression | undefined {
  if (!runsCallback(assertion)) return undefined;

  if (isExpectCall(assertion)) return assertion.arguments[0];
  const resolved = nodeAssertCall(assertion);

  if (resolved === undefined || resolved.via === 'direct') return assertion.arguments[0];

  if (resolved.via === 'call') return assertion.arguments[1];
  const list = assertion.arguments[1] && constArrayLiteral(assertion.arguments[1]);
  const first = list && ts.isArrayLiteralExpression(list) ? list.elements[0] : undefined;

  return first && !ts.isSpreadElement(first) && !ts.isOmittedExpression(first) ? first : undefined;
}

/**
 * The validator of a node:assert call that runs a function (`assert.throws(fn, validate)`, `assert.rejects(fn,
 * validate)`), at the position its invocation form gives. node:assert calls a validator function with what was thrown,
 * and the assertion passes or fails on what it returns. Undefined when there is none or the position cannot be read.
 */
function assertValidatorArgument(assertion: ts.CallExpression): ts.Expression | undefined {
  const resolved = nodeAssertCall(assertion);

  if (resolved === undefined || !RUNNING_ASSERTIONS.has(resolved.name)) return undefined;

  if (resolved.via === 'direct') return assertion.arguments[1];

  if (resolved.via === 'call') return assertion.arguments[2];
  const list = assertion.arguments[1] && constArrayLiteral(assertion.arguments[1]);
  const second = list && ts.isArrayLiteralExpression(list) ? list.elements[1] : undefined;

  return second && !ts.isOmittedExpression(second)
    ? ts.isSpreadElement(second)
      ? second.expression
      : second
    : undefined;
}

/** Matchers that call the predicate they are given with the value under test. */
const PREDICATE_MATCHERS = new Set(['satisfy', 'satisfies', 'toSatisfy', 'toSatisfyAll', 'toSatisfyAny']);

/** Assertion methods that run the function they are given: `assert.throws(fn)`, AVA's `t.throws(fn)` and the like. */
const RUNNING_ASSERTIONS = new Set([
  'throws',
  'rejects',
  'doesNotThrow',
  'doesNotReject',
  'throwsAsync',
  'notThrows',
  'notThrowsAsync',
]);

/**
 * Whether an assertion runs the function it is given: a throw matcher (`expect(fn).toThrow()`, chai's
 * `expect(fn).to.throw()`), or an assert method that calls it (`assert.throws(fn, /bad/)`).
 */
function runsCallback(assertion: ts.CallExpression): boolean {
  // Only a matcher that is called runs it (`expect(fn).not.toThrow()`); one only read (`typeof expect(fn).toThrow`)
  // runs nothing.
  if (
    matcherNames(assertion, true).some(
      (name) => name.startsWith('toThrow') || name === 'throw' || name === 'throws',
    )
  )
    return true;
  // A node:assert call as resolved, through `.call`, `.apply` and brackets (`assert['throws'].call(null, fn)`).
  const resolved = nodeAssertCall(assertion);

  if (resolved !== undefined) return RUNNING_ASSERTIONS.has(resolved.name);
  const callee = skipParens(assertion.expression);

  return (
    (ts.isPropertyAccessExpression(callee) && RUNNING_ASSERTIONS.has(callee.name.text)) ||
    // `throws(fn)` imported from an assertion module (`node:assert`), under any local name.
    (ts.isIdentifier(callee) && RUNNING_ASSERTIONS.has(assertModuleBinding(callee)?.exported ?? ''))
  );
}

/** The name of a member access: `a.b` and `a['b']` name `b`; a computed `a[key]` names none. */
function memberName(access: ts.PropertyAccessExpression | ts.ElementAccessExpression): string | undefined {
  if (ts.isPropertyAccessExpression(access)) return access.name.text;
  const argument = access.argumentExpression;

  return ts.isStringLiteralLike(argument) || ts.isNumericLiteral(argument) ? argument.text : undefined;
}

/** The variable and property path a callee or assertion subject names (`onSave`, `props.onSave`), if plain. */
function mockReference(expression: ts.Expression, checker: ts.TypeChecker): MockReference | undefined {
  const path: string[] = [];
  let current = skipParens(expression);

  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
    const name = memberName(current);

    if (name === undefined) return undefined;
    path.unshift(name);
    current = skipParens(current.expression);
  }

  if (!ts.isIdentifier(current)) return undefined;
  const symbol = valueSymbol(current, checker);

  return symbol ? { symbol, path } : undefined;
}

/**
 * The member chain of the global `document` an expression reads or writes (`document.body.className`), without
 * spaces. With `outermost`, the chain is extended over the accesses made on the expression.
 */
function documentChain(
  expression: ts.Expression,
  checker: ts.TypeChecker,
  outermost = false,
): string | undefined {
  let top: ts.Node = expression;

  while (
    outermost &&
    (ts.isPropertyAccessExpression(top.parent) || ts.isElementAccessExpression(top.parent)) &&
    top.parent.expression === top
  )
    top = top.parent;
  let root: ts.Expression = skipParens(top as ts.Expression);

  while (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root))
    root = skipParens(root.expression);

  if (!ts.isIdentifier(root)) return undefined;
  const rest = top.getText().replace(/\s+/g, '').slice(root.text.length);
  const base = documentBase(root, checker, 0);

  // The bare global `document` names no member of the page.
  return base === undefined || (base === 'document' && rest === '') ? undefined : base + rest;
}

/**
 * The `document` chain an identifier stands for: the global `document`, or a local holding part of it (`const body =
 * document.body`, `const { body } = document`).
 */
function documentBase(identifier: ts.Identifier, checker: ts.TypeChecker, depth: number): string | undefined {
  const symbol = checker.getSymbolAtLocation(identifier);
  const declarations = symbol?.declarations ?? [];

  if (identifier.text === 'document' && declarations.every((item) => item.getSourceFile().isDeclarationFile))
    return 'document';
  const declaration = symbol?.valueDeclaration;

  if (!declaration || depth > 3) return undefined;

  if (ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) && declaration.initializer)
    return (
      documentChain(declaration.initializer, checker) ?? documentRoot(declaration.initializer, checker, depth)
    );

  if (
    ts.isBindingElement(declaration) &&
    ts.isObjectBindingPattern(declaration.parent) &&
    !declaration.dotDotDotToken
  ) {
    const holder = declaration.parent.parent;
    const property = declaration.propertyName ?? declaration.name;

    if (!ts.isVariableDeclaration(holder) || !holder.initializer || !ts.isIdentifier(property))
      return undefined;
    const base =
      documentChain(holder.initializer, checker) ?? documentRoot(holder.initializer, checker, depth);

    return base === undefined ? undefined : `${base}.${property.text}`;
  }

  return undefined;
}

/** `document` itself (or a local holding it) as an initializer. */
function documentRoot(expression: ts.Expression, checker: ts.TypeChecker, depth: number): string | undefined {
  const value = skipParens(expression);

  return ts.isIdentifier(value) ? documentBase(value, checker, depth + 1) : undefined;
}

/**
 * The write to the page a node makes, if any: an assignment to a `document` member, or content put into one
 * (`innerHTML`, `appendChild`, …). `scope` is the code that may fill an element it appends.
 */
function documentWriteOf(node: ts.Node, scope: ts.Node, checker: ts.TypeChecker): DocumentWrite | undefined {
  let written: ts.Expression | undefined;
  let content = false;

  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  ) {
    content = ts.isPropertyAccessExpression(node.left) && CONTENT_PROPERTIES.has(node.left.name.text);
    written = content && ts.isPropertyAccessExpression(node.left) ? node.left.expression : node.left;
  } else if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    CONTENT_METHODS.has(node.expression.name.text)
  ) {
    content = true;
    written = node.expression.expression;
  }
  const chain = written && documentChain(written, checker);

  if (!chain) return undefined;
  // `document.body.appendChild(anchor)` with `anchor = document.createElement('button')` the test never fills: an
  // empty element no text query can find, though a query by role or structure can.
  const empty =
    content &&
    ts.isCallExpression(node) &&
    node.arguments.length === 1 &&
    emptyElement(node.arguments[0], scope, checker);

  return { chain, end: node.getEnd(), content, empty };
}

const setupWritesCache = new WeakMap<ts.SourceFile, { node: ts.Node; scope: ts.Node }[]>();

/**
 * The writes to the page made by a file's shared setup (module or describe level, `beforeEach`/`beforeAll`) whose
 * code runs, worked out once per file; which tests they run before is decided per test.
 */
function setupWriteNodes(
  source: ts.SourceFile,
  checker: ts.TypeChecker,
): { node: ts.Node; scope: ts.Node }[] {
  let found = setupWritesCache.get(source);

  if (!found) {
    found = descendants(source)
      .filter(
        (node) =>
          (ts.isBinaryExpression(node) || ts.isCallExpression(node)) &&
          runsBefore(node, undefined) &&
          writeRuns(node, source, checker) &&
          documentWriteOf(node, source, checker) !== undefined,
      )
      .map((node) => ({ node, scope: node }));

    // Writes of a named function registered as a hook (`beforeEach(reset)`), scoped to the registration.
    for (const hook of descendants(source))
      for (const fn of namedHook(hook, runner.setup, checker))
        for (const node of descendants(fn))
          if (!inNestedFunction(node, fn) && documentWriteOf(node, fn, checker) !== undefined)
            found.push({ node, scope: hook });
    setupWritesCache.set(source, found);
  }

  return found;
}

/** Calls that make the page fire events, so listeners given to `addEventListener` may run. */
const EVENT_SOURCES = /^(?:fireEvent|userEvent|user)$|^(?:dispatchEvent|click|focus|blur|submit)$/;

/**
 * Whether code in a test body runs: every function between it and the body is called (where written, or by name in
 * the body), or given to a call other than `expect`. A listener given to `addEventListener` runs only if the body
 * makes events fire (`fireEvent`, `userEvent`, `dispatchEvent`, `click()`).
 */
function writeRuns(
  node: ts.Node,
  body: ts.Node,
  checker: ts.TypeChecker,
  running: ReadonlySet<ts.Node> = new Set(),
  exportsRun = false,
  following: Set<ts.Node> = new Set(),
): boolean {
  for (let current = node.parent; current && current !== body; current = current.parent) {
    if (!isFunctionLike(current)) continue;

    // A function whose callers are being followed (a cycle) is not shown to run by them.
    if (following.has(current)) return false;

    // Known to run: a helper the test calls, whose code is being followed.
    if (running.has(current)) return true;
    let fn: ts.Node = current;

    while (ts.isParenthesizedExpression(fn.parent)) fn = fn.parent;
    const parent = fn.parent;

    if (ts.isCallExpression(parent) && parent.expression === fn) continue;

    if (
      (ts.isCallExpression(parent) || ts.isNewExpression(parent)) &&
      parent.arguments?.includes(fn as ts.Expression)
    ) {
      if (ts.isCallExpression(parent) && isAssertionChainCall(parent)) return false;
      const callee = skipParens(parent.expression);

      if (
        ts.isPropertyAccessExpression(callee) &&
        callee.name.text === 'addEventListener' &&
        !firesEvents(body)
      )
        return false;
      continue;
    }
    const name = ts.isFunctionDeclaration(current)
      ? current.name
      : ts.isVariableDeclaration(parent) && parent.initializer === fn && ts.isIdentifier(parent.name)
        ? parent.name
        : undefined;
    const symbol = name && checker.getSymbolAtLocation(name);
    const called =
      symbol !== undefined &&
      referencesOf(symbol, body.getSourceFile(), checker).some(
        (item) =>
          item !== name &&
          contains(body, item) &&
          ((ts.isCallExpression(item.parent) && item.parent.expression === item) ||
            ((ts.isCallExpression(item.parent) || ts.isNewExpression(item.parent)) &&
              item.parent.arguments?.includes(item) === true &&
              !(ts.isCallExpression(item.parent) && isAssertionChainCall(item.parent)))) &&
          // The call itself must run: not inside another function nothing calls (`function unused() { mount(); }`).
          writeRuns(item, body, checker, running, exportsRun, new Set(following).add(current as ts.Node)),
      );

    // An exported function may be called from another file, such as a shared render helper in `test-utils`.
    if (!called && !(exportsRun && name !== undefined && isExported(current, name))) return false;
  }

  return true;
}

/**
 * Whether a node sits in an inline event handler (`on*` attribute) of a DOM or third-party element while the test body
 * fires no event, so the handler never runs.
 */
function inUnfiredHandler(node: ts.Node, body: ts.Node, ctx: Ctx): boolean {
  for (let current = node.parent; current && current !== body; current = current.parent) {
    if (!isFunctionLike(current)) continue;
    let fn: ts.Node = current;

    while (ts.isParenthesizedExpression(fn.parent)) fn = fn.parent;
    const expression = fn.parent;
    const attribute = expression?.parent;

    if (
      expression &&
      ts.isJsxExpression(expression) &&
      attribute &&
      ts.isJsxAttribute(attribute) &&
      ts.isIdentifier(attribute.name) &&
      /^on[A-Z]/.test(attribute.name.text)
    ) {
      const element = attribute.parent.parent;

      if (
        resolveProjectCall(element, ctx.checker, ctx.projectSet, ctx.root) === undefined &&
        helperBody(element, ctx) === undefined &&
        !firesEvents(body)
      )
        return true;
    }
  }

  return false;
}

/** The test callback (or other function given to a call) a node sits in, where events for it would be fired. */
function eventScope(node: ts.Node): ts.Node {
  for (let current = node.parent; current; current = current.parent)
    if (
      isFunctionLike(current) &&
      ts.isCallExpression(current.parent) &&
      current.parent.arguments.includes(current as ts.Expression)
    )
      return current;

  return node.getSourceFile();
}

/**
 * Whether a function is exported from its file: `export function f`, `export const f = …`, `export default f` or
 * `export { f as g }`.
 */
function isExported(fn: ts.Node, name: ts.Identifier): boolean {
  const exportKeyword = (node: ts.Node) =>
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some((item) => item.kind === ts.SyntaxKind.ExportKeyword);

  if (ts.isFunctionDeclaration(fn) && exportKeyword(fn)) return true;
  const statement = name.parent?.parent?.parent;

  if (statement && ts.isVariableStatement(statement) && exportKeyword(statement)) return true;

  return descendants(fn.getSourceFile()).some(
    (item) =>
      (ts.isExportSpecifier(item) &&
        (item.propertyName ?? item.name).text === name.text &&
        !item.parent.parent.moduleSpecifier) ||
      (ts.isExportAssignment(item) && ts.isIdentifier(item.expression) && item.expression.text === name.text),
  );
}

/** Whether a test body makes events fire on the page. */
function firesEvents(body: ts.Node): boolean {
  return descendants(body).some((node) => {
    if (!ts.isCallExpression(node)) return false;
    const callee = skipParens(node.expression);
    let root: ts.Expression = callee;

    while (ts.isPropertyAccessExpression(root)) root = skipParens(root.expression);

    return (
      (ts.isPropertyAccessExpression(callee) && EVENT_SOURCES.test(callee.name.text)) ||
      (ts.isIdentifier(root) && EVENT_SOURCES.test(root.text))
    );
  });
}

/** A write of the test to the page: the member chain written, where, and whether it put content there. */
interface DocumentWrite {
  chain: string;
  end: number;
  content: boolean;
  /** The content is an element the test created and left empty. */
  empty?: boolean;
}

/** Testing Library queries that match an element by its text or attributes, which an empty element has none of. */
const TEXT_QUERY = /By(?:Text|LabelText|PlaceholderText|DisplayValue|AltText|Title|TestId)$/;

function isTextQuery(node: ts.Node): boolean {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    TEXT_QUERY.test(node.expression.name.text)
  );
}

/**
 * Whether a value is a local made by `document.createElement(...)` that the body never fills: no member of it is
 * assigned and no method is called on it.
 */
function emptyElement(value: ts.Expression | undefined, body: ts.Node, checker: ts.TypeChecker): boolean {
  const local = value && skipParens(value);

  if (!local || !ts.isIdentifier(local)) return false;
  const symbol = checker.getSymbolAtLocation(local);
  const initializer = variableInitializer(symbol?.valueDeclaration);
  const created =
    initializer &&
    ts.isCallExpression(initializer) &&
    ts.isPropertyAccessExpression(initializer.expression) &&
    initializer.expression.name.text === 'createElement' &&
    ts.isIdentifier(initializer.expression.expression) &&
    initializer.expression.expression.text === 'document';

  if (!created) return false;

  return !descendants(body).some((item) => {
    if (!ts.isIdentifier(item) || checker.getSymbolAtLocation(item) !== symbol) return false;
    const access = item.parent;

    if (
      !(ts.isPropertyAccessExpression(access) || ts.isElementAccessExpression(access)) ||
      access.expression !== item
    )
      return false;
    const outer = access.parent;

    return (
      (ts.isCallExpression(outer) && outer.expression === access) ||
      (ts.isBinaryExpression(outer) &&
        outer.left === access &&
        outer.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        outer.operatorToken.kind <= ts.SyntaxKind.LastAssignment)
    );
  });
}

/** Properties whose assignment replaces the content of an element. */
const CONTENT_PROPERTIES = new Set(['innerHTML', 'outerHTML', 'textContent', 'innerText']);

/** Methods that put content into an element. */
const CONTENT_METHODS = new Set([
  'appendChild',
  'append',
  'prepend',
  'insertBefore',
  'replaceChildren',
  'insertAdjacentHTML',
  'insertAdjacentElement',
]);

/** Properties of the global `document` that hold part of the rendered page. */
const DOCUMENT_PROPERTIES = new Set(['body', 'documentElement', 'activeElement']);

/** Methods of the global `document` that query the rendered page, read only when called. */
const DOCUMENT_METHODS = new Set([
  'querySelector',
  'querySelectorAll',
  'getElementById',
  'getElementsByClassName',
  'getElementsByTagName',
  'getElementsByName',
]);

/** A read of the page through the global `document` (not a local of that name), where Testing Library renders. */
function isDocumentRead(node: ts.Node, checker: ts.TypeChecker): boolean {
  if (!ts.isPropertyAccessExpression(node)) return false;
  const name = node.name.text;
  // `document.querySelector` as a value (`expect(document.querySelector).toBeTypeOf('function')`) queries nothing.
  const called = ts.isCallExpression(node.parent) && node.parent.expression === node;

  if (!DOCUMENT_PROPERTIES.has(name) && !(DOCUMENT_METHODS.has(name) && called)) return false;
  const receiver = skipParens(node.expression);

  // `document.body`, or the same through a local holding `document` (`const doc = document; doc.body`).
  return ts.isIdentifier(receiver) && documentBase(receiver, checker, 0) === 'document';
}

/** The variable an identifier names; in `{ value }` that is the variable, not the property it makes. */
function valueSymbol(identifier: ts.Identifier, checker: ts.TypeChecker): ts.Symbol | undefined {
  return ts.isShorthandPropertyAssignment(identifier.parent) && identifier.parent.name === identifier
    ? checker.getShorthandAssignmentValueSymbol(identifier.parent)
    : checker.getSymbolAtLocation(identifier);
}

/** The initializer of the variable declaration a name or a destructured binding (`const { a } = f()`) belongs to. */
function variableInitializer(declaration: ts.Declaration | undefined): ts.Expression | undefined {
  let current: ts.Node | undefined = declaration;

  while (
    current &&
    (ts.isBindingElement(current) || ts.isObjectBindingPattern(current) || ts.isArrayBindingPattern(current))
  )
    current = current.parent;

  return current && ts.isVariableDeclaration(current) ? current.initializer : undefined;
}

/** Testing Library queries: `getByText`, `queryAllByRole`, `findByLabelText` and the like. */
const DOCUMENT_QUERY = /^(?:get|query|find)(?:All)?By[A-Z]/;

/**
 * A Testing Library query of the document: `screen.getByText(...)` or `within(element)`, with `screen` and `within`
 * imported from a `@testing-library/*` package (directly or through a local module that re-exports them).
 */
function isDocumentQuery(call: ts.CallExpression, checker: ts.TypeChecker): boolean {
  const callee = skipParens(call.expression);

  // `const { getByText } = screen; getByText('x')`, `const find = screen.getByText; find('x')`.
  if (ts.isIdentifier(callee) && screenQueryFunction(callee, checker, 0)) return true;

  if (!ts.isPropertyAccessExpression(callee) || !DOCUMENT_QUERY.test(callee.name.text)) return false;
  const receiver = skipParens(callee.expression);

  if (testingLibraryMember(receiver, checker) === 'screen') return true;
  // A query on what `within(element)` returns, inline or kept in a local; `within(...)` alone queries nothing.
  const scoped = ts.isIdentifier(receiver)
    ? variableInitializer(valueSymbol(receiver, checker)?.valueDeclaration)
    : receiver;
  const within = scoped && skipParens(scoped);

  return (
    within !== undefined &&
    ts.isCallExpression(within) &&
    testingLibraryMember(within.expression, checker) === 'within' &&
    within.arguments[0] !== undefined &&
    fromRenderedPage(within.arguments[0], checker, 0)
  );
}

/** Whether a local holds a query of `screen`: destructured from it, taken off it, or an alias of either. */
function screenQueryFunction(identifier: ts.Identifier, checker: ts.TypeChecker, depth: number): boolean {
  const declaration = checker.getSymbolAtLocation(identifier)?.valueDeclaration;

  if (!declaration || depth > 5) return false;

  if (ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent)) {
    const property = declaration.propertyName ?? declaration.name;
    const holder = declaration.parent.parent;

    return (
      ts.isIdentifier(property) &&
      DOCUMENT_QUERY.test(property.text) &&
      ts.isVariableDeclaration(holder) &&
      holder.initializer !== undefined &&
      testingLibraryMember(holder.initializer, checker) === 'screen'
    );
  }
  const initializer =
    ts.isVariableDeclaration(declaration) && declaration.initializer && skipParens(declaration.initializer);

  if (!initializer) return false;

  if (ts.isIdentifier(initializer)) return screenQueryFunction(initializer, checker, depth + 1);

  return (
    ts.isPropertyAccessExpression(initializer) &&
    DOCUMENT_QUERY.test(initializer.name.text) &&
    testingLibraryMember(initializer.expression, checker) === 'screen'
  );
}

/**
 * Whether an element comes from the rendered page: a Testing Library query, a read of the global `document`, what a
 * mounting call (`render`) or a local helper returns, through local variables. A detached
 * `document.createElement(...)` or a value the test built does not.
 */
function fromRenderedPage(expression: ts.Expression, checker: ts.TypeChecker, depth: number): boolean {
  if (depth > 5) return false;

  return [expression, ...descendants(expression)].some((item) => {
    if (ts.isCallExpression(item)) {
      if (isDocumentQuery(item, checker)) return true;
      const callee = skipParens(item.expression);
      const fn = ts.isIdentifier(callee) ? localFunction(callee, checker) : undefined;

      // A local helper gives what it returns (`openDropdown()` returning a query, `renderDialog()` a render result).
      if (fn && isFunctionLike(fn) && fn.body)
        return (ts.isBlock(fn.body) ? returnedExpressions(fn.body) : [fn.body as ts.Expression]).some(
          (returned) => fromRenderedPage(returned, checker, depth + 1),
        );

      if (rendererKind(item.expression, checker) === 'document') return true;
    }

    if (isDocumentRead(item, checker)) return true;

    if (!ts.isIdentifier(item)) return false;
    const initializer = variableInitializer(valueSymbol(item, checker)?.valueDeclaration);

    return (
      initializer !== undefined &&
      initializer !== expression &&
      fromRenderedPage(initializer, checker, depth + 1)
    );
  });
}

/**
 * The `@testing-library/*` export an expression names: an imported identifier (`screen`) or a member of a namespace
 * import (`rtl.screen` with `import * as rtl from '@testing-library/react'`).
 */
function testingLibraryMember(expression: ts.Expression, checker: ts.TypeChecker): string | undefined {
  const value = skipParens(expression);

  if (ts.isIdentifier(value)) return testingLibraryExport(value, checker);

  if (!ts.isPropertyAccessExpression(value) || !ts.isIdentifier(skipParens(value.expression)))
    return undefined;
  const source = importSource(skipParens(value.expression) as ts.Identifier, checker);
  const namespace = (checker.getSymbolAtLocation(skipParens(value.expression))?.declarations ?? []).some(
    ts.isNamespaceImport,
  );

  return namespace && source?.startsWith('@testing-library/') ? value.name.text : undefined;
}

/** The name a `@testing-library/*` package exports that an identifier refers to, if it refers to one. */
function testingLibraryExport(identifier: ts.Identifier, checker: ts.TypeChecker): string | undefined {
  const symbol = checker.getSymbolAtLocation(identifier);

  for (const declaration of symbol?.declarations ?? []) {
    if (!ts.isImportSpecifier(declaration)) continue;
    const specifier = declaration.parent.parent.parent.moduleSpecifier;

    if (ts.isStringLiteral(specifier) && specifier.text.startsWith('@testing-library/'))
      return (declaration.propertyName ?? declaration.name).text;

    // Re-exported by a local module (`export * from '@testing-library/react'` in `test/utils.tsx`).
    const aliased =
      symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : undefined;

    if (
      aliased?.declarations?.some((item) => /[\\/]@testing-library[\\/]/.test(item.getSourceFile().fileName))
    )
      return aliased.getName();
  }

  return undefined;
}

/**
 * Whether the assertions compare only locals of `body` that it sets to constants, unconditionally, after `after`
 * (the end of the first awaited project call): `const values = []; await acquire(); values.push(1);
 * expect(values).toEqual([1])`. Such a record shows that the test got past the await, and nothing else.
 */
function recordsProgress(
  assertions: ts.CallExpression[],
  body: ts.Node,
  after: number,
  checker: ts.TypeChecker,
): boolean {
  const compared = assertions.flatMap(comparedValues);
  const inAssertion = (node: ts.Node) => compared.some((value) => contains(value, node) || value === node);
  const records = new Set<ts.Symbol>();

  for (const value of compared)
    for (const identifier of [value, ...descendants(value)].filter(ts.isIdentifier)) {
      // `values.length`: the property name is not a variable.
      if (ts.isPropertyAccessExpression(identifier.parent) && identifier.parent.name === identifier) continue;

      if (isCompileTimeConstant(identifier, checker)) continue;
      const symbol = checker.getSymbolAtLocation(identifier);

      if (!symbol) return false;
      records.add(symbol);
    }

  if (records.size === 0) return false;

  return [...records].every((symbol) => {
    const declaration = symbol.valueDeclaration;

    if (
      !declaration ||
      !ts.isVariableDeclaration(declaration) ||
      !contains(body, declaration) ||
      inNestedFunction(declaration, body) ||
      (declaration.initializer && !isCompileTimeConstant(declaration.initializer, checker))
    )
      return false;
    let writes = 0;

    for (const node of descendants(body)) {
      if (!ts.isIdentifier(node) || node === declaration.name) continue;

      if (checker.getSymbolAtLocation(node) !== symbol || inAssertion(node)) continue;
      const statement = constantWrite(node, checker);

      // Every other use must be a constant write in a statement of the body itself, after the await.
      if (!statement || statement.parent !== body || statement.getStart() < after) return false;
      writes++;
    }

    return writes > 0;
  });
}

/**
 * The statement around `x.push(1)`, `x = 1`, `x += 1` or `x++` when `identifier` is the `x` it writes a constant
 * to.
 */
function constantWrite(
  identifier: ts.Identifier,
  checker: ts.TypeChecker,
): ts.ExpressionStatement | undefined {
  const parent = identifier.parent;
  let write: ts.Expression | undefined;

  if (
    ts.isPropertyAccessExpression(parent) &&
    parent.expression === identifier &&
    parent.name.text === 'push' &&
    ts.isCallExpression(parent.parent) &&
    parent.parent.expression === parent &&
    parent.parent.arguments.every((argument) => isCompileTimeConstant(argument, checker))
  )
    write = parent.parent;
  else if (
    ts.isBinaryExpression(parent) &&
    parent.left === identifier &&
    parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
    isCompileTimeConstant(parent.right, checker)
  )
    write = parent;
  else if (
    (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) &&
    [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(parent.operator)
  )
    write = parent;

  return write && ts.isExpressionStatement(write.parent) ? write.parent : undefined;
}

/** `Date.now()`, `performance.now()` or `new Date()`: a reading of the clock. */
function isClockReading(expression: ts.Expression): boolean {
  const value = skipParens(expression);

  if (ts.isNewExpression(value))
    return ts.isIdentifier(value.expression) && value.expression.text === 'Date' && !value.arguments?.length;

  return (
    ts.isCallExpression(value) &&
    value.arguments.length === 0 &&
    ts.isPropertyAccessExpression(value.expression) &&
    value.expression.name.text === 'now' &&
    ts.isIdentifier(value.expression.expression) &&
    ['Date', 'performance'].includes(value.expression.expression.text)
  );
}

/** Whether a node sits in a function nested in `body`, which runs at another time than `body` itself. */
function inNestedFunction(node: ts.Node, body: ts.Node): boolean {
  for (let current = node.parent; current && current !== body; current = current.parent)
    if (isFunctionLike(current)) return true;

  return false;
}

/** Promise methods whose callbacks run with the settled result of what they are called on. */
const CONTINUATIONS = new Set(['then', 'catch', 'finally']);

/**
 * The project symbols a call reaches: directly, through a function defined in test code, or as a method of a
 * project value (`Schema.parse(x)` exercises the project's `Schema`).
 */
function callInfo(node: Invocation, ctx: Ctx): CallInfo {
  const cached = ctx.callInfo.get(node);

  if (cached) return cached;
  const none: CallInfo = { targets: [], helperAsserts: false, opaque: false };
  const direct = resolveProjectCall(node, ctx.checker, ctx.projectSet, ctx.root);
  let info: CallInfo;

  // A JSX element renders the component its tag names once it is mounted: what that component (or a local component
  // of the test file and whatever it calls) produces is in the document. An element that is only created
  // (`expect(<Dialog />).toBeTruthy()`, `const unused = <Dialog />`) runs nothing.
  // Server rendering (`renderToString(<Dialog />)`) runs the component into the string it returns, not the document.
  const mount = isJsxInvocation(node) ? mountedJsx(node, ctx) : undefined;

  if (isJsxInvocation(node) && !mount) {
    ctx.callInfo.set(node, none);

    return none;
  }
  const rendered = mount === 'document';
  const deferred = mount === 'returned';
  const passThrough = rendered && isJsxInvocation(node) && suppliesOnlyForeignChildren(node, ctx);

  if (direct)
    info = {
      ...none,
      targets: [
        {
          symbol: direct,
          ownArgs: true,
          assertedInside: false,
          flowsToResult: true,
          rendered,
          passThrough,
          ...(deferred ? { deferred } : {}),
        },
      ],
    };
  else {
    const helper = helperBody(node, ctx);
    const receiver = helper ? undefined : projectReceiver(node, ctx);

    if (helper) {
      info = helperInfo(helper, ctx);

      // `check(t)` with a real context, while another call hands `check` a plain object: its assertions are not
      // counted where it is followed from, so whether this call asserts is unknown, never "no assertion".
      if (handsContextToMixedCallback(node, helper, ctx.checker))
        info = { ...info, opaque: true, assertionsUnknown: true };
      // `checkObj(svc)` with the helper calling `o.price(1)`: calls of project code made through its parameter, which
      // the helper's own analysis cannot resolve. What they reach is unknown, not absent.
      else if (projectValueCalledThroughParameter(node, helper, ctx)) info = { ...info, opaque: true };

      // What a local component renders is what it returns: calls whose result does not reach that are not shown.
      if (mount)
        info = {
          ...info,
          targets: info.targets.map((target) => ({
            ...target,
            rendered: rendered && target.flowsToResult,
            deferred: deferred && target.flowsToResult,
          })),
        };
      // A call of a factory (`make()`): what it returns as JSX is rendered only if this call's result is mounted.
      else if (info.targets.some((target) => target.deferred)) {
        const result = mountedExpression(node, ctx, 0);

        info = {
          ...info,
          targets: info.targets.flatMap((target) =>
            !target.deferred
              ? [target]
              : !result
                ? []
                : result === 'returned'
                  ? [target]
                  : [{ ...target, deferred: false, rendered: result === 'document' }],
          ),
        };
      }
    } else if (receiver)
      info = {
        ...none,
        targets: [{ symbol: receiver, ownArgs: false, assertedInside: false, flowsToResult: true, rendered }],
      };
    else
      info = {
        ...none,
        opaque:
          !ts.isTaggedTemplateExpression(node) && !isJsxInvocation(node) && isOpaqueCall(node, ctx.checker),
      };
  }
  const known = new Set(info.targets.map((t) => t.symbol));
  // Built-ins such as `map` and test helpers call the functions they are given. Project code is followed into:
  // a function it only stores (`registry.push(fn)`) is not counted as called.
  const projectReceives =
    info.targets.some((t) => t.ownArgs) || (!direct && projectReceiver(node, ctx) !== undefined);
  const passed = passedProjectFunctions(node, ctx, projectReceives).filter((symbol) => !known.has(symbol));

  // `[13, 37].map(helper)`: a built-in runs a test helper it is given and hands back what the helper returns.
  if (info.targets.length === 0 && !(ts.isCallExpression(node) && isAssertionChainCall(node))) {
    const helpers = argumentsOf(node)
      .map((argument) => skipParens(argument))
      .filter(ts.isIdentifier)
      .map((argument) => helperBodyOf(argument, ctx))
      .filter((body): body is ts.Node => body !== undefined);

    if (helpers.length > 0) {
      const followed = helpers.map((body) => helperInfo(body, ctx));
      info = {
        targets: followed.flatMap((helper) => helper.targets),
        helperAsserts: info.helperAsserts || followed.some((helper) => helper.helperAsserts),
        opaque: info.opaque || followed.some((helper) => helper.opaque),
      };
    }
  }

  if (passed.length > 0)
    info = {
      ...info,
      targets: [
        ...info.targets,
        ...passed.map((symbol) => ({ symbol, ownArgs: false, assertedInside: false, flowsToResult: true })),
      ],
    };
  // `assert.throws(explode)`, `expect(explode).toThrow()`: an assertion that runs the project function it is given
  // calls it and checks how it behaves, as `() => explode()` would. Other matchers only compare it as a value.
  const runArgument =
    ts.isCallExpression(node) && (isExpectCall(node) || isAssertCall(node))
      ? runCallbackArgument(node)
      : undefined;
  const run =
    runArgument !== undefined
      ? [runArgument].flatMap((argument) => {
          const value = skipValueWrappers(argument);
          // `api['explode']` with a literal key names the member as `api.explode` does.
          const key =
            ts.isElementAccessExpression(value) &&
            (ts.isStringLiteralLike(value.argumentExpression) ||
              ts.isNumericLiteral(value.argumentExpression))
              ? value.argumentExpression
              : undefined;

          if (!ts.isIdentifier(value) && !ts.isPropertyAccessExpression(value) && key === undefined)
            return [];

          if (ctx.checker.getTypeAtLocation(value).getCallSignatures().length === 0) return [];
          const symbol =
            key !== undefined ? ctx.checker.getSymbolAtLocation(key) : aliasTarget(value, ctx.checker);
          const id = projectSymbolId(symbol, ctx.checker, ctx.projectSet, ctx.root);

          return id && !known.has(id) ? [id] : [];
        })
      : [];
  // `assert.throws(fn, validate)` with a project validator: node:assert runs it, and the test passes or fails on what it
  // returns. That call is not resolved here, and what it checks is unknown, not absent.
  const validator =
    ts.isCallExpression(node) && isAssertCall(node) ? assertValidatorArgument(node) : undefined;

  if (
    validator !== undefined &&
    !builtinValue(validator, ctx.checker) &&
    mayBeProjectValue(validator, ctx, new Set())
  )
    info = { ...info, opaque: true };

  if (run.length > 0)
    info = {
      ...info,
      targets: [
        ...info.targets,
        ...run.map((symbol) => ({ symbol, ownArgs: false, assertedInside: true, flowsToResult: true })),
      ],
    };

  // `expect(x)` with `expect` imported from a local module not shown to re-export the runner's: it may assert, or not.
  // Unknown, never "no assertion".
  if (ts.isCallExpression(node) && unknownAssertionBinding(node))
    info = { ...info, opaque: true, assertionsUnknown: true };
  ctx.callInfo.set(node, info);

  return info;
}

/**
 * Whether a render is given a `container` option that is not part of the page: an element the test creates and does
 * not append to the document, or any value not shown to come from it.
 */
function detachedContainer(call: ts.CallExpression, checker: ts.TypeChecker): boolean {
  // The options object: written inline, held in a local (`const options = { container }`), or spread into one.
  const containerOf = (
    expression: ts.Expression | undefined,
    depth: number,
  ): ts.Expression | null | undefined => {
    let options = expression && skipParens(expression);

    if (options && ts.isIdentifier(options))
      options = variableInitializer(valueSymbol(options, checker)?.valueDeclaration) ?? options;

    if (!options || !ts.isObjectLiteralExpression(options) || depth > 3) return undefined;
    let found: ts.Expression | null | undefined;

    for (const property of options.properties) {
      if (ts.isSpreadAssignment(property)) {
        const inner = containerOf(property.expression, depth + 1);

        if (inner !== undefined) found = inner;
      } else if (property.name && ts.isIdentifier(property.name) && property.name.text === 'container')
        found = ts.isPropertyAssignment(property)
          ? skipParens(property.initializer)
          : ts.isShorthandPropertyAssignment(property)
            ? property.name
            : null;
    }

    return found;
  };
  const value = containerOf(call.arguments[1], 0);

  // No container given: Testing Library appends one to the page. A container not shown to be in the page keeps the
  // output out of it.
  return value === undefined ? false : value === null || detachedNode(value, checker);
}

/** React's `createPortal`, by the name it is imported under (`createPortal`, `ReactDOM.createPortal`). */
function isCreatePortal(expression: ts.Expression, checker: ts.TypeChecker): boolean {
  const callee = skipParens(expression);

  return ts.isIdentifier(callee)
    ? importedName(callee, checker) === 'createPortal'
    : ts.isPropertyAccessExpression(callee) && callee.name.text === 'createPortal';
}

/**
 * Whether a DOM node is not shown to be part of the page: an element the test creates and does not append to the
 * document, or any value not shown to come from it.
 */
function detachedNode(node: ts.Expression, checker: ts.TypeChecker): boolean {
  const value = skipParens(node);

  if (documentChain(value, checker) !== undefined) return false;

  if (!ts.isIdentifier(value)) return true;
  const symbol = valueSymbol(value, checker);
  const initializer = variableInitializer(symbol?.valueDeclaration);

  if (initializer && documentChain(initializer, checker) !== undefined) return false;

  // Appended to the page (`document.body.appendChild(container)`).
  return !(symbol ? referencesOf(symbol, value.getSourceFile(), checker) : []).some(
    (item) =>
      ts.isCallExpression(item.parent) &&
      item.parent.arguments.includes(item) &&
      ts.isPropertyAccessExpression(item.parent.expression) &&
      CONTENT_METHODS.has(item.parent.expression.name.text) &&
      documentChain(item.parent.expression.expression, checker) !== undefined,
  );
}

/** Renderer names that other libraries use too: only taken as renderers when imported from these packages. */
const AMBIGUOUS_RENDERERS: Record<string, RegExp> = {
  mount: /^enzyme(?:$|\/)/,
  shallow: /^enzyme(?:$|\/)/,
  create: /^react-test-renderer(?:$|\/)/,
};

/**
 * What kind of renderer a callee is: `render`/`rerender`/`hydrate` draw into the page; server rendering, and
 * `create`/`shallow`/`mount` imported from react-test-renderer or Enzyme (directly or as `TestRenderer.create`), render
 * into their own output. Anything else renders nothing known.
 */
function rendererKind(expression: ts.Expression, checker: ts.TypeChecker): Mount {
  const callee = skipParens(expression);
  const identifier = ts.isIdentifier(callee)
    ? callee
    : ts.isPropertyAccessExpression(callee) && ts.isIdentifier(skipParens(callee.expression))
      ? (skipParens(callee.expression) as ts.Identifier)
      : undefined;
  const name = ts.isIdentifier(callee)
    ? importedName(callee, checker)
    : ts.isPropertyAccessExpression(callee)
      ? callee.name.text
      : undefined;

  if (name === undefined) return undefined;

  if (MOUNTING_FUNCTIONS.has(name)) return 'document';
  const source = identifier && importSource(identifier, checker);
  const ambiguous = AMBIGUOUS_RENDERERS[name];

  if (ambiguous) return source !== undefined && ambiguous.test(source) ? 'string' : undefined;

  return STRING_RENDERING_FUNCTIONS.has(name) ? 'string' : undefined;
}

/** The module an imported identifier comes from (`enzyme` for `import { mount } from 'enzyme'`). */
function importSource(identifier: ts.Identifier, checker: ts.TypeChecker): string | undefined {
  for (const declaration of checker.getSymbolAtLocation(identifier)?.declarations ?? []) {
    const statement = ts.isImportSpecifier(declaration)
      ? declaration.parent.parent.parent
      : ts.isNamespaceImport(declaration)
        ? declaration.parent.parent
        : ts.isImportClause(declaration)
          ? declaration.parent
          : undefined;

    if (statement && ts.isStringLiteral(statement.moduleSpecifier)) return statement.moduleSpecifier.text;
  }

  return undefined;
}

/** Whether a call runs a function whose body is visible (test code or project code), not a declaration. */
function hasFunctionBody(call: ts.CallExpression | ts.NewExpression, checker: ts.TypeChecker): boolean {
  let symbol = aliasTarget(call.expression, checker);

  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);

  return (symbol?.declarations ?? [])
    .map((item) => (ts.isVariableDeclaration(item) && item.initializer ? skipParens(item.initializer) : item))
    .some(
      (item) => isFunctionLike(item) && item.body !== undefined && !item.getSourceFile().isDeclarationFile,
    );
}

/** The name a module exports that an imported identifier stands for, or the identifier's own name. */
function importedName(identifier: ts.Identifier, checker: ts.TypeChecker): string {
  const declaration = checker.getSymbolAtLocation(identifier)?.declarations?.[0];

  return declaration && ts.isImportSpecifier(declaration)
    ? (declaration.propertyName ?? declaration.name).text
    : identifier.text;
}

const setupRendersCache = new WeakMap<ts.SourceFile, { node: Invocation; call: ts.CallExpression }[]>();

/**
 * The renders of a file's `beforeEach` hooks, worked out once per file; which tests they run before is decided per
 * test. The mounting call itself must run in the hook (`beforeEach(() => render(<Dialog />))`, `render(ui)` with a
 * `ui` element made elsewhere, or a render helper): an element only made or stored there renders nothing. Renders in
 * `beforeAll` or directly at module or describe level are left out, since Testing Library cleans the page up after
 * each test and only the first test would see them.
 */
function setupRenders(source: ts.SourceFile, ctx: Ctx): { node: Invocation; call: ts.CallExpression }[] {
  let found = setupRendersCache.get(source);

  if (!found) {
    found = [];
    const rendered = (node: Invocation) => callInfo(node, ctx).targets.some((target) => target.rendered);

    for (const call of descendants(source)) {
      if (!ts.isCallExpression(call) || !inBeforeEach(call)) continue;

      if (rendered(call)) {
        found.push({ node: call, call });
        continue;
      }
      collect(call, call);
    }

    // `beforeEach(mount)` with `function mount() { render(<Dialog />); }`: the renders of the named function, scoped
    // to the registration.
    for (const hook of descendants(source))
      for (const fn of namedHook(hook, runner.beforeEach, ctx.checker))
        for (const call of descendants(fn))
          if (ts.isCallExpression(call) && !inNestedFunction(call, fn)) {
            if (rendered(call)) found.push({ node: call, call: hook as ts.CallExpression });
            else collect(call, hook as ts.CallExpression);
          }
    setupRendersCache.set(source, found);
  }

  return found;

  function collect(call: ts.CallExpression, scope: ts.CallExpression): void {
    const rendered = (node: Invocation) => callInfo(node, ctx).targets.some((target) => target.rendered);

    for (const argument of call.arguments) {
      // Elements given to this call, inline or through a local holding them.
      const initializer = ts.isIdentifier(skipParens(argument))
        ? variableInitializer(ctx.checker.getSymbolAtLocation(skipParens(argument))?.valueDeclaration)
        : undefined;

      for (const root of initializer ? [argument, initializer] : [argument])
        for (const node of [root, ...descendants(root)])
          if (
            isJsxInvocation(node) &&
            jsxTop(ts.isJsxOpeningElement(node) ? node.parent : node, ctx.checker) === root &&
            rendered(node)
          )
            (found as { node: Invocation; call: ts.CallExpression }[]).push({ node, call: scope });
    }
  }
}

/**
 * The body of a local function registered by name with a hook (`beforeEach(mount)`), when the registration is shared
 * setup (see `runsBefore`).
 */
function namedHook(node: ts.Node, hooks: Set<string>, checker: ts.TypeChecker): ts.Node[] {
  if (
    !ts.isCallExpression(node) ||
    !ts.isIdentifier(node.expression) ||
    !hooks.has(node.expression.text) ||
    !runsBefore(node, undefined)
  )
    return [];
  const argument = node.arguments[0] && skipParens(node.arguments[0]);
  const fn = argument && ts.isIdentifier(argument) ? localFunction(argument, checker) : undefined;

  return fn && isFunctionLike(fn) && fn.body ? [fn.body] : [];
}

/** Whether code runs as shared setup inside a `beforeEach` hook (see `runsBefore`). */
function inBeforeEach(node: ts.Node): boolean {
  if (!runsBefore(node, undefined)) return false;

  for (let current = node.parent; current; current = current.parent)
    if (isFunctionLike(current) && ts.isCallExpression(current.parent)) {
      const callee = current.parent.expression;

      if (runner.beforeEach.has(runnerExport(callee)?.name ?? '')) return true;
    }

  return false;
}

/** Whether an expression is a JSX element (or a choice of elements), the description of what to render. */
function isElementDescription(expression: ts.Expression, checker: ts.TypeChecker): boolean {
  return [expression, ...descendants(expression)].some(
    (item) =>
      isJsxInvocation(item) &&
      jsxTop(ts.isJsxOpeningElement(item) ? item.parent : item, checker) === expression,
  );
}

/** Functions that mount the element they are given: Testing Library, react-dom, react-test-renderer, Enzyme. */
const MOUNTING_FUNCTIONS = new Set(['render', 'rerender', 'hydrate', 'hydrateRoot']);

/**
 * Functions that run the components of an element into what they return, outside the page: server rendering to a
 * string of HTML, react-test-renderer's `create`, and Enzyme's `shallow` and `mount` (which attaches to a node of its
 * own, not the document, unless told otherwise).
 */
const STRING_RENDERING_FUNCTIONS = new Set([
  'renderToString',
  'renderToStaticMarkup',
  'create',
  'shallow',
  'mount',
]);

/**
 * How a JSX element is mounted: into the document, into the returned output of a renderer (`'string'`: server
 * rendering, a test renderer), or not at all.
 */
type Mount = 'document' | 'string' | 'returned' | undefined;

/**
 * The strongest of several ways an element may be mounted. `'returned'`: a function returns it, so it is mounted
 * wherever the result of each call of that function is, decided per call.
 */
function combineMounts(mounts: Mount[]): Mount {
  return mounts.includes('document')
    ? 'document'
    : mounts.includes('string')
      ? 'string'
      : mounts.includes('returned')
        ? 'returned'
        : undefined;
}

/** Whether an element is mounted by a renderer, as opposed to only returned or not at all. */
function isMounted(mount: Mount): boolean {
  return mount === 'document' || mount === 'string';
}

/**
 * Whether a JSX element is mounted: it (or the JSX tree it sits in) is given to a function that mounts it, to a
 * function of the test code or the project (a render helper), or is returned by a function (a component or a helper,
 * judged where that is used), directly or through a local variable that is.
 */
function mountedJsx(node: ts.JsxSelfClosingElement | ts.JsxOpeningElement, ctx: Ctx): Mount {
  const own = ts.isJsxOpeningElement(node) ? node.parent : node;
  const top = jsxTop(own, ctx.checker);

  // Enzyme's `shallow` runs only the root component: elements nested in it stay descriptions.
  if (top !== own && ts.isCallExpression(top.parent) && isShallow(top.parent.expression, ctx.checker))
    return undefined;

  return mountedExpression(own, ctx, 0);
}

/** Enzyme's `shallow`, imported from `enzyme` (`shallow(...)` or `enzyme.shallow(...)`). */
function isShallow(expression: ts.Expression, checker: ts.TypeChecker): boolean {
  const callee = skipParens(expression);
  const identifier = ts.isIdentifier(callee)
    ? callee
    : ts.isPropertyAccessExpression(callee) && ts.isIdentifier(skipParens(callee.expression))
      ? (skipParens(callee.expression) as ts.Identifier)
      : undefined;
  const name = ts.isIdentifier(callee)
    ? importedName(callee, checker)
    : ts.isPropertyAccessExpression(callee)
      ? callee.name.text
      : undefined;
  const source = identifier && importSource(identifier, checker);

  return name === 'shallow' && source !== undefined && /^enzyme(?:$|\/)/.test(source);
}

/**
 * How an element given as the `index`-th argument of a helper or project function is mounted: where the function
 * hands that parameter to a renderer, directly or through further helpers. Unknown bodies mount nothing.
 */
function argumentMount(
  call: ts.CallExpression | ts.NewExpression,
  index: number,
  ctx: Ctx,
  depth: number,
  returns: ResultMounts = new Map(),
  running: ReadonlySet<ts.Node> = new Set(),
): Mount {
  if (index < 0 || depth > 5) return undefined;
  let symbol = aliasTarget(call.expression, ctx.checker);

  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = ctx.checker.getAliasedSymbol(symbol);
  const fn = (symbol?.declarations ?? [])
    .map((item) => (ts.isVariableDeclaration(item) && item.initializer ? skipParens(item.initializer) : item))
    .find(
      (item) => isFunctionLike(item) && item.body !== undefined && !item.getSourceFile().isDeclarationFile,
    );

  if (!fn || !isFunctionLike(fn) || !fn.body) return undefined;
  const parameter = fn.parameters[index];

  if (!parameter || parameter.dotDotDotToken || !ts.isIdentifier(parameter.name)) return undefined;
  const target = ctx.checker.getSymbolAtLocation(parameter.name);
  const mounts = descendants(fn.body)
    .filter((item) => ts.isIdentifier(item) && ctx.checker.getSymbolAtLocation(item) === target)
    .map((item) => mountedExpression(item, ctx, depth + 1, returns, new Set(running).add(fn)));
  const mount = combineMounts(mounts);

  // `wrap(<Dialog />)` with `wrap = (ui) => ui`: mounted where this call's result is.
  return mount === 'returned' ? mountedExpression(call, ctx, depth + 1, returns, running) : mount;
}

/** The function a JSX tag names when its code is visible (test code or project code), not a declaration. */
function componentFunction(
  element: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
  checker: ts.TypeChecker,
): ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression | ts.MethodDeclaration | undefined {
  if (ts.isJsxNamespacedName(element.tagName)) return undefined;
  let symbol = aliasTarget(element.tagName as ts.Expression, checker);

  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  const fn = (symbol?.declarations ?? [])
    .map((item) => (ts.isVariableDeclaration(item) && item.initializer ? skipParens(item.initializer) : item))
    .find(
      (item) => isFunctionLike(item) && item.body !== undefined && !item.getSourceFile().isDeclarationFile,
    );

  return fn && isFunctionLike(fn) ? fn : undefined;
}

/**
 * How an element given as the `name` prop of a component is mounted: where the component's own code puts that prop
 * (`function Layout({ header }) { return <main>{header}</main>; }`), judged like any other expression, and only if the
 * component itself is mounted. Components whose body is not visible (intrinsic, third-party) mount nothing.
 */
function propMount(
  element: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
  name: string,
  ctx: Ctx,
  depth: number,
  returns: ResultMounts = new Map(),
  running: ReadonlySet<ts.Node> = new Set(),
): Mount {
  const fn = componentFunction(element, ctx.checker);

  if (!fn?.body) return undefined;
  const parameter = fn.parameters[0];

  if (!parameter) return undefined;
  const reads: ts.Expression[] = [];

  if (ts.isIdentifier(parameter.name)) {
    // `props.header`
    const props = ctx.checker.getSymbolAtLocation(parameter.name);

    for (const item of descendants(fn.body))
      if (
        ts.isPropertyAccessExpression(item) &&
        item.name.text === name &&
        ts.isIdentifier(item.expression) &&
        ctx.checker.getSymbolAtLocation(item.expression) === props
      )
        reads.push(item);
  } else if (ts.isObjectBindingPattern(parameter.name)) {
    // `{ header }` or `{ header: top }`
    const binding = parameter.name.elements.find((item) => {
      const property = item.propertyName ?? item.name;

      return !item.dotDotDotToken && ts.isIdentifier(property) && property.text === name;
    });
    const local =
      binding && ts.isIdentifier(binding.name) ? ctx.checker.getSymbolAtLocation(binding.name) : undefined;

    if (local)
      for (const item of descendants(fn.body))
        if (ts.isIdentifier(item) && ctx.checker.getSymbolAtLocation(item) === local) reads.push(item);
  }
  // What the component returns is mounted exactly as this element is, so a prop it puts into its returned JSX is too.
  const elementMount =
    reads.length > 0
      ? mountedExpression(
          ts.isJsxOpeningElement(element) ? element.parent : element,
          ctx,
          depth + 1,
          returns,
          running,
        )
      : undefined;
  const inner = new Map(returns).set(fn, elementMount);
  // The component runs where its element is rendered, so its own body does not need a caller in its file.
  const mounts = reads.map((read) =>
    mountedExpression(read, ctx, depth + 1, inner, new Set(running).add(fn)),
  );

  return combineMounts(mounts);
}

/** The outermost expression of the JSX tree an element sits in, through conditionals, arrays and parentheses. */
function jsxTop(expression: ts.Node, checker: ts.TypeChecker): ts.Node {
  let current = expression;
  for (;;) {
    const parent = current.parent;

    // A prop value (`<Ignore unused={<Dialog />} />`) is handed to that component, which may not render it: it is
    // judged as an argument, not as part of the tree around it.
    if (ts.isJsxExpression(parent) && ts.isJsxAttribute(parent.parent)) break;

    // So are the children of a component whose code is visible (`<Ignore><Dialog /></Ignore>`); intrinsic and
    // third-party elements are taken to render their children.
    if (
      ts.isJsxElement(parent) &&
      parent.children.includes(current as ts.JsxChild) &&
      componentFunction(parent.openingElement, checker) !== undefined
    )
      break;

    if (
      ts.isJsxElement(parent) ||
      ts.isJsxFragment(parent) ||
      ts.isJsxExpression(parent) ||
      ts.isJsxAttribute(parent) ||
      ts.isJsxAttributes(parent) ||
      ts.isJsxOpeningElement(parent) ||
      ts.isJsxSelfClosingElement(parent) ||
      ts.isParenthesizedExpression(parent) ||
      ts.isAsExpression(parent) ||
      ts.isArrayLiteralExpression(parent) ||
      (ts.isConditionalExpression(parent) && parent.condition !== current) ||
      (ts.isBinaryExpression(parent) &&
        [
          ts.SyntaxKind.AmpersandAmpersandToken,
          ts.SyntaxKind.BarBarToken,
          ts.SyntaxKind.QuestionQuestionToken,
        ].includes(parent.operatorToken.kind))
    ) {
      current = parent;
      continue;
    }
    break;
  }

  return current;
}

/**
 * Components whose returned JSX is known to be mounted a given way while judging one element: inside
 * `<Providers><Dialog /></Providers>` in a test, what `Providers` returns is mounted as that element is.
 */
type ResultMounts = ReadonlyMap<ts.Node, Mount>;

function mountedExpression(
  expression: ts.Node,
  ctx: Ctx,
  depth: number,
  returns: ResultMounts = new Map(),
  running: ReadonlySet<ts.Node> = new Set(),
): Mount {
  const current = jsxTop(expression, ctx.checker);
  const parent = current.parent;

  // Returned by a component or factory: mounted where what the function returns is, so only if that is.
  if (ts.isReturnStatement(parent) || (ts.isArrowFunction(parent) && parent.body === current)) {
    let fn: ts.Node | undefined = parent;

    while (fn && !isFunctionLike(fn)) fn = fn.parent;

    if (!fn) return undefined;

    // Mounted where each call's result is: decided at the call (`render(make())`), not by other calls in the file.
    return returns.has(fn) ? returns.get(fn) : 'returned';
  }

  if (
    (ts.isCallExpression(parent) || ts.isNewExpression(parent)) &&
    parent.arguments?.includes(current as ts.Expression)
  ) {
    const index = parent.arguments?.indexOf(current as ts.Expression) ?? -1;

    // The mounting call must run: not in a function nothing calls (`function unused() { render(<Dialog />); }`).
    // Functions reached by following a helper the test calls run; others need a caller or an export.
    if (!writeRuns(parent, parent.getSourceFile(), ctx.checker, running, true)) return undefined;

    // A helper or project function with a body (even one named `mount`): mounted only where it hands the element to
    // a renderer. Otherwise a renderer recognized by name and, for ambiguous names, by the package it comes from.
    if (hasFunctionBody(parent, ctx.checker))
      return argumentMount(parent, index, ctx, depth, returns, running);

    // `createPortal(<Dialog />, document.body)`: rendered where the portal is mounted, into its destination.
    if (ts.isCallExpression(parent) && index === 0 && isCreatePortal(parent.expression, ctx.checker)) {
      const portal = mountedExpression(parent, ctx, depth + 1, returns, running);
      const destination = parent.arguments[1];

      return portal === 'document' && destination && detachedNode(destination, ctx.checker)
        ? 'string'
        : portal;
    }
    const kind = rendererKind(parent.expression, ctx.checker);

    // `render(ui, { container: document.createElement('div') })`: a container that is not in the page keeps the
    // output out of it; what the render returns still holds it.
    return kind === 'document' && ts.isCallExpression(parent) && detachedContainer(parent, ctx.checker)
      ? 'string'
      : kind;
  }

  // `<Wrapper><Dialog /></Wrapper>`: mounted where the component renders its children.
  if (ts.isJsxElement(parent) && parent.children.includes(current as ts.JsxChild))
    return depth < 8 ? propMount(parent.openingElement, 'children', ctx, depth, returns, running) : undefined;

  // `<Layout header={<Dialog />} />`: mounted where the component renders that prop.
  if (ts.isJsxExpression(parent) && ts.isJsxAttribute(parent.parent)) {
    const attribute = parent.parent;
    const element = attribute.parent.parent;

    return ts.isIdentifier(attribute.name) && depth < 8
      ? propMount(element, attribute.name.text, ctx, depth, returns, running)
      : undefined;
  }

  // `const ui = <Dialog />; render(ui)`.
  if (
    ts.isVariableDeclaration(parent) &&
    parent.initializer === current &&
    ts.isIdentifier(parent.name) &&
    depth < 3
  ) {
    const symbol = ctx.checker.getSymbolAtLocation(parent.name);

    const mounts = (symbol ? referencesOf(symbol, parent.getSourceFile(), ctx.checker) : [])
      .filter((item) => item !== parent.name)
      .map((item) => mountedExpression(item, ctx, depth + 1, returns, running));

    return combineMounts(mounts);
  }

  return undefined;
}

const referencesCache = new WeakMap<ts.SourceFile, Map<ts.Symbol, ts.Identifier[]>>();

/** The identifiers of a file that name a symbol, indexed once per file. */
function referencesOf(symbol: ts.Symbol, source: ts.SourceFile, checker: ts.TypeChecker): ts.Identifier[] {
  let references = referencesCache.get(source);

  if (!references) {
    references = new Map();

    for (const item of descendants(source)) {
      if (!ts.isIdentifier(item)) continue;
      const named = checker.getSymbolAtLocation(item);

      if (named) {
        const list = references.get(named);

        if (list) list.push(item);
        else references.set(named, [item]);
      }
    }
    referencesCache.set(source, references);
  }

  return references.get(symbol) ?? [];
}

/**
 * Whether a rendered element's own children hold no component of the project or the test: only text, intrinsic or
 * third-party elements and values (`<Providers><Button>Go</Button></Providers>`, `<Providers>{children}</Providers>`).
 * Without children, the content is the component's own.
 */
function suppliesOnlyForeignChildren(
  node: ts.JsxSelfClosingElement | ts.JsxOpeningElement,
  ctx: Ctx,
): boolean {
  // The effective children: child nodes, a `children` attribute, or `children` in a spread object literal.
  const children: ts.Node[] = ts.isJsxOpeningElement(node)
    ? node.parent.children.filter((child) => !(ts.isJsxText(child) && child.containsOnlyTriviaWhiteSpaces))
    : [];

  for (const attribute of node.attributes.properties) {
    if (
      ts.isJsxAttribute(attribute) &&
      ts.isIdentifier(attribute.name) &&
      attribute.name.text === 'children' &&
      attribute.initializer
    )
      children.push(attribute.initializer);

    if (ts.isJsxSpreadAttribute(attribute)) {
      let value = skipParens(attribute.expression);

      if (ts.isIdentifier(value))
        value = variableInitializer(ctx.checker.getSymbolAtLocation(value)?.valueDeclaration) ?? value;

      if (ts.isObjectLiteralExpression(value))
        for (const property of value.properties)
          if (property.name && ts.isIdentifier(property.name) && property.name.text === 'children')
            children.push(property);
    }
  }

  if (children.length === 0) return false;

  return !children.some((child) =>
    [child, ...descendants(child)].some(
      (item) =>
        isJsxInvocation(item) &&
        (resolveProjectCall(item, ctx.checker, ctx.projectSet, ctx.root) !== undefined ||
          helperBody(item, ctx) !== undefined),
    ),
  );
}

/** `X.method(...)` or `X.a.b(...)` where `X` is a value declared in a project file. */
function projectReceiver(node: Invocation, ctx: Ctx): string | undefined {
  const callee = skipParens(calleeOf(node));

  if (!ts.isPropertyAccessExpression(callee) && !ts.isElementAccessExpression(callee)) return undefined;
  let current: ts.Expression = callee;

  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current))
    current = skipParens(current.expression);

  if (!ts.isIdentifier(current)) return undefined;
  let symbol = ctx.checker.getSymbolAtLocation(current);

  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = ctx.checker.getAliasedSymbol(symbol);

  // A namespace import's members resolve directly; the module itself is not a value under test.
  if (!symbol || symbol.flags & ts.SymbolFlags.ValueModule) return undefined;

  return projectSymbolId(symbol, ctx.checker, ctx.projectSet, ctx.root);
}

/**
 * Node.js functions that run code static analysis cannot see, by module: other processes, and source text that
 * `node:vm` compiles at run time (`runInNewContext('f(1)', { f })`).
 */
const OPAQUE_FUNCTIONS: Record<string, Set<string>> = {
  child_process: new Set(['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']),
  vm: new Set([
    'runInNewContext',
    'runInContext',
    'runInThisContext',
    'compileFunction',
    'Script',
    'SourceTextModule',
  ]),
};

/** The `OPAQUE_FUNCTIONS` module a specifier names (`vm`, `node:vm`), if any. */
function opaqueModule(specifier: string): string | undefined {
  const name = specifier.replace(/^node:/, '');

  return Object.hasOwn(OPAQUE_FUNCTIONS, name) ? name : undefined;
}

/**
 * A dynamic `import()`, a Node.js child_process call, or code compiled by `node:vm`: what runs there is invisible
 * to static analysis.
 */
function isOpaqueCall(node: ts.CallExpression | ts.NewExpression, checker: ts.TypeChecker): boolean {
  // A top-level `const { test } = require('node:test')` binds the runner's API or assertions as an import does.
  if (ts.isCallExpression(node) && staticRunnerRequireCall(node)) return false;

  if (ts.isCallExpression(node) && isRuntimeLoad(node, checker)) return true;
  // By import source, which works without @types/node: `spawnSync(...)`, `cp.spawnSync(...)`, `new vm.Script(...)`.
  const callee = skipParens(node.expression);
  const local = ts.isPropertyAccessExpression(callee) ? skipParens(callee.expression) : callee;
  const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;

  if (ts.isIdentifier(local))
    for (const declaration of checker.getSymbolAtLocation(local)?.declarations ?? []) {
      const imported = ts.isImportSpecifier(declaration)
        ? {
            from: declaration.parent.parent.parent,
            name: (declaration.propertyName ?? declaration.name).text,
          }
        : ts.isNamespaceImport(declaration)
          ? { from: declaration.parent.parent, name }
          : ts.isImportClause(declaration)
            ? { from: declaration.parent, name }
            : undefined;
      const specifier = imported?.from.moduleSpecifier;

      const module = specifier && ts.isStringLiteral(specifier) ? opaqueModule(specifier.text) : undefined;

      if (module && imported?.name !== undefined && OPAQUE_FUNCTIONS[module]?.has(imported.name)) return true;
    }
  let symbol = checker.getSymbolAtLocation(node.expression);

  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);

  if (!symbol) return false;
  const symbolName = symbol.getName();

  // Through the types of @types/node, for the forms the import source does not show.
  return (symbol.declarations ?? []).some((declaration) => {
    const module = /[\\/](child_process|vm)\.d\.ts$/.exec(declaration.getSourceFile().fileName)?.[1];

    return module !== undefined && OPAQUE_FUNCTIONS[module]?.has(symbolName) === true;
  });
}

/** Whether a callee is a `getBuiltinModule` member (`process.getBuiltinModule`), on any object. */
function getsBuiltinModule(callee: ts.Expression): boolean {
  const node = skipParens(callee);

  return (
    (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
    memberName(node) === 'getBuiltinModule'
  );
}

/** Whether a member is called right away (`process.getBuiltinModule('fs')`), through parentheses at most. */
function calledDirectly(node: ts.Expression): boolean {
  let current: ts.Node = node;

  while (ts.isParenthesizedExpression(current.parent)) current = current.parent;

  return ts.isCallExpression(current.parent) && current.parent.expression === current;
}

/** The text of a property name or binding name that is an identifier or a string literal; undefined otherwise. */
function nameText(name: ts.Node): string | undefined {
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : undefined;
}

/**
 * `import()`, `require(...)`, `createRequire(...)`, `process.getBuiltinModule(...)`, or a loader made by
 * `createRequire`: modules loaded at run time.
 */
function isRuntimeLoad(node: ts.CallExpression, checker: ts.TypeChecker): boolean {
  // Local JSON data (`require('./data.json')`) loads no code.
  if (loadsLocalJson(node)) return false;

  if (node.expression.kind === ts.SyntaxKind.ImportKeyword || getsBuiltinModule(node.expression)) return true;
  // `require(...)` and `createRequire(...)` load modules at run time, which static imports do not show.
  if (ts.isIdentifier(node.expression) && ['require', 'createRequire'].includes(node.expression.text))
    return true;
  // A loader made by `createRequire` (`const load = createRequire(import.meta.url); load('./x')`).
  if (!ts.isIdentifier(node.expression)) return false;
  const declaration = checker.getSymbolAtLocation(node.expression)?.valueDeclaration;
  const initializer =
    declaration && ts.isVariableDeclaration(declaration) && declaration.initializer
      ? skipParens(declaration.initializer)
      : undefined;

  return (
    initializer !== undefined &&
    ts.isCallExpression(initializer) &&
    ts.isIdentifier(initializer.expression) &&
    initializer.expression.text === 'createRequire'
  );
}

function helperInfo(body: ts.Node, ctx: Ctx): CallInfo {
  const cached = ctx.helperInfo.get(body);

  if (cached) return cached;
  // Recursive helpers see themselves as reaching nothing while they are being analysed.
  ctx.helperInfo.set(body, { targets: [], helperAsserts: false, opaque: false });
  // Followed from a call, a function is not the callback of the test being read, even when it calls itself.
  const callback = contextCallback;
  contextCallback = undefined;
  let analysis: ReturnType<typeof analyzeBody>;

  try {
    analysis = analyzeBody(body, ctx);
  } finally {
    contextCallback = callback;
  }
  const bySymbol = new Map<string, Target>();
  // Calls the helper handed mocks to that it also returns (`return props;`).
  const returnedMocks = new Set<Invocation>();

  for (const expression of ts.isBlock(body) ? returnedExpressions(body) : ts.isExpression(body) ? [body] : [])
    for (const item of [expression, ...descendants(expression)])
      if (ts.isIdentifier(item)) {
        const symbol = valueSymbol(item, ctx.checker);

        for (const [call, given] of analysis.mockHolders)
          if (given.some((reference) => reference.symbol === symbol)) returnedMocks.add(call);
      }
  // Mocks the caller can see: declared outside this helper.
  const outside = ({ symbol }: MockReference) =>
    !(symbol.declarations ?? []).some((declaration) => contains(body, declaration));

  for (const entry of analysis.calls) {
    const { node, target } = entry;
    const previous = bySymbol.get(target.symbol);
    const assertedInside =
      target.assertedInside ||
      (target.flowsToResult &&
        analysis.asserted.has(node) &&
        !(target.passThrough && analysis.outputOnly.has(node)) &&
        keysMatch(analysis.assertedKeys.get(node), target)) ||
      analysis.observed.has(entry);
    const flowsToResult = target.flowsToResult && analysis.returned.has(node);
    // Which keys of the result carry this symbol: calls that do not reach the result add none, and only a call that
    // reaches all of it (`null`) widens to the whole result.
    const keys = analysis.returnedKeys.get(node);
    const previousKeys =
      previous && (previous.flowsToResult || previous.returnsMocks)
        ? (previous.resultKeys ?? null)
        : undefined;
    const merged =
      keys === undefined
        ? previousKeys
        : keys === null || previousKeys === null
          ? null
          : new Set([...(previousKeys ?? []), ...keys]);
    const resultKeys = merged ? [...merged] : undefined;
    // What a nested helper does with a mock it is given is decided inside it, where its own targets record it.
    const handed = helperBody(node, ctx) ? [] : (analysis.handed.get(node) ?? []);
    const observedBy = [...(previous?.observedBy ?? []), ...(target.observedBy ?? []), ...handed].filter(
      outside,
    );
    bySymbol.set(target.symbol, {
      symbol: target.symbol,
      ownArgs: false,
      assertedInside: assertedInside || previous?.assertedInside === true,
      flowsToResult: flowsToResult || previous?.flowsToResult === true,
      rendered: target.rendered === true || previous?.rendered === true,
      deferred: (target.deferred === true && flowsToResult) || previous?.deferred === true,
      // Pass-through only if every rendering of it in the helper is.
      passThrough: target.passThrough === true && (previous === undefined || previous.passThrough === true),
      returnsMocks: returnedMocks.has(node) || previous?.returnsMocks === true,
      ...(resultKeys ? { resultKeys } : {}),
      ...(observedBy.length > 0 ? { observedBy } : {}),
    });
  }
  const info: CallInfo = {
    targets: [...bySymbol.values()],
    helperAsserts: analysis.assertions.length > 0 || analysis.helperAsserts,
    opaque: analysis.opaque,
    ...(analysis.assertionsUnknown ? { assertionsUnknown: true } : {}),
    observesDocument: analysis.observesDocument,
  };
  ctx.helperInfo.set(body, info);

  return info;
}

/** Whether a file is test code inside the root: not project code, a declaration file or a dependency. */
function isTestCodeFile(sourceFile: ts.SourceFile, ctx: Ctx): boolean {
  const file = path.resolve(sourceFile.fileName);
  const relative = path.relative(ctx.root, file);

  return !(
    sourceFile.isDeclarationFile ||
    ctx.projectSet.has(file) ||
    relative.startsWith('..') ||
    path.isAbsolute(relative) ||
    relative.split(path.sep).includes('node_modules')
  );
}

/**
 * Whether a file imports the test runner's assertions or its mock API as values (`import { expect } from 'vitest'`,
 * `import { vi } from 'vitest'`): that only runs inside a test run, so it is test code wherever it lives. Types and
 * other modules of the runner (a config helper such as `vitest/config`) do not count.
 */
function importsRunnerRuntime(source: ts.SourceFile): boolean {
  return source.statements.some((statement) => {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) return false;

    if (!ts.isStringLiteral(statement.moduleSpecifier) || !runner.modules.has(statement.moduleSpecifier.text))
      return false;
    const bindings = statement.importClause?.namedBindings;

    // `import * as vitest from 'vitest'` brings in all of it.
    if (bindings && ts.isNamespaceImport(bindings)) return true;

    return (
      bindings !== undefined &&
      ts.isNamedImports(bindings) &&
      bindings.elements.some(
        (element) =>
          !element.isTypeOnly && runner.runtimeExports.has((element.propertyName ?? element.name).text),
      )
    );
  });
}

/** The body of the function a call invokes, when that function is test code inside the root. */
function helperBody(node: Invocation, ctx: Ctx): ts.Node | undefined {
  return helperBodyOf(calleeOf(node), ctx);
}

/** The body of the function an expression names, when that function is test code inside the root. */
function helperBodyOf(expression: ts.Expression, ctx: Ctx): ts.Node | undefined {
  let symbol = ctx.checker.getSymbolAtLocation(expression);

  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = ctx.checker.getAliasedSymbol(symbol);

  for (const declaration of symbol?.declarations ?? []) {
    const fn =
      ts.isVariableDeclaration(declaration) && declaration.initializer
        ? skipParens(declaration.initializer)
        : declaration;

    if (!isFunctionLike(fn) || !fn.body || !isTestCodeFile(fn.getSourceFile(), ctx)) continue;

    return fn.body;
  }

  return undefined;
}

function isFunctionLike(
  node: ts.Node,
): node is ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression | ts.MethodDeclaration {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node) ||
    ts.isMethodDeclaration(node)
  );
}

/**
 * Whether a function inside `value` reaches whoever receives `value`: it is `value` itself or sits in array and
 * object literals of it, not in an argument another call already consumes (`Array.from(n, () => ...)`, `xs.map(f)`).
 */
function handedOver(fn: ts.Node, value: ts.Node): boolean {
  for (let current = fn; current !== value; current = current.parent) {
    const parent = current.parent;

    if (!parent) return false;

    if (
      (ts.isCallExpression(parent) || ts.isNewExpression(parent)) &&
      parent.arguments?.includes(current as ts.Expression) &&
      !isProxyHandler(parent, current)
    )
      return false;

    // Not inside another function's body either: only the outermost functions are handed over.
    if (isFunctionLike(parent) && parent !== fn) return false;
  }

  return true;
}

/**
 * Whether an expression creates a mock of the test runner: `vi.fn(...)` or `vi.spyOn(...)`, possibly configured
 * further (`vi.fn().mockReturnValue(1)`).
 */
function isMockCreation(expression: ts.Expression, checker: ts.TypeChecker): boolean {
  let current = skipParens(expression);

  while (ts.isCallExpression(current)) {
    const role = mockCall(current, checker);

    if (role === 'create' || role === 'spy') return true;

    if (!ts.isPropertyAccessExpression(current.expression)) return false;
    current = skipParens(current.expression.expression);
  }

  return false;
}

/**
 * The local variables an invocation is given that hold mocks of the test runner: mocks themselves, named anywhere in its
 * arguments, and objects holding mocks (`const props = { onSave: vi.fn() }; render(<Dialog {...props} />)`). What a
 * local function called there returns (`render(<Tabs {...defaultProps()} />)`, `useShortcuts(params())`) and what an
 * object it is given holds (`editorRef = { current: mockEditor }`) are followed.
 */
function mockHoldersPassed(call: Invocation, checker: ts.TypeChecker): MockHolders {
  const cached = mockHoldersCache.get(call);

  if (cached) return cached;
  const result = findMockHolders(call, checker);
  mockHoldersCache.set(call, result);

  return result;
}

/** What `mockHoldersPassed` finds; a member path names the property of a container that was passed. */
interface MockHolders {
  mocks: ts.VariableDeclaration[];
  containers: { declaration: ts.VariableDeclaration; path: string[]; except?: string[] }[];
}

const mockHoldersCache = new WeakMap<Invocation, MockHolders>();
const invocationsGivenCache = new WeakMap<ts.SourceFile, Map<ts.VariableDeclaration, Invocation[]>>();

/**
 * The invocations of a file's shared setup (module or describe level, `beforeEach`/`beforeAll`) that are given a mock
 * variable (see `mockHoldersPassed`), worked out once per file.
 */
function invocationsGiven(declaration: ts.VariableDeclaration, checker: ts.TypeChecker): Invocation[] {
  const source = declaration.getSourceFile();
  let given = invocationsGivenCache.get(source);

  if (!given) {
    given = new Map();

    // Only shared setup can run before a test body (see `runsBefore`); calls inside tests are left out here.
    for (const node of descendants(source))
      if (isInvocation(node) && runsBefore(node, undefined))
        for (const mock of mockHoldersPassed(node, checker).mocks) {
          const list = given.get(mock);

          if (list) list.push(node);
          else given.set(mock, [node]);
        }
    invocationsGivenCache.set(source, given);
  }

  return given.get(declaration) ?? [];
}

function findMockHolders(call: Invocation, checker: ts.TypeChecker): MockHolders {
  const mocks = new Set<ts.VariableDeclaration>();
  const containers = new Map<
    string,
    { declaration: ts.VariableDeclaration; path: string[]; except?: string[] }
  >();
  const followed = new Set<string>();
  const ids = new Map<ts.Node, number>();
  // Each value with the top-level properties of it that do not reach the callee (`<Dialog {...props} onSave={x} />`
  // replaces `props.onSave`).
  const values: { expression: ts.Expression; except: Set<string> }[] = handedValues(call, checker);
  const follow = (node: ts.Node, key: string, expressions: ts.Expression[], except = new Set<string>()) => {
    if (!ids.has(node)) ids.set(node, ids.size);
    const id = `${ids.get(node)}:${key}:${[...except].join(',')}`;

    if (followed.has(id) || followed.size >= 20) return;
    followed.add(id);
    values.push(...expressions.map((expression) => ({ expression, except })));
  };

  for (let index = 0; index < values.length; index++) {
    const { expression: argument, except } = values[index] as (typeof values)[number];
    const literal = skipParens(argument);

    // An object literal hands over its properties but the replaced ones.
    if (ts.isObjectLiteralExpression(literal) && except.size > 0) {
      for (const property of literal.properties) {
        const name = property.name && ts.isIdentifier(property.name) ? property.name.text : undefined;

        if (name !== undefined && except.has(name)) continue;

        if (ts.isPropertyAssignment(property))
          values.push({ expression: property.initializer, except: new Set() });
        else if (ts.isShorthandPropertyAssignment(property))
          values.push({ expression: property.name, except: new Set() });
        else if (ts.isSpreadAssignment(property)) values.push({ expression: property.expression, except });
      }
      continue;
    }

    if (ts.isCallExpression(literal) && except.size > 0) {
      const fn = localFunction(skipParens(literal.expression), checker);

      if (fn && isFunctionLike(fn) && fn.body)
        follow(
          fn,
          '',
          ts.isBlock(fn.body) ? returnedExpressions(fn.body) : [fn.body as ts.Expression],
          except,
        );
      continue;
    }

    for (const item of [argument, ...descendants(argument)]) {
      if (ts.isCallExpression(item)) {
        const fn = localFunction(skipParens(item.expression), checker);

        if (fn && isFunctionLike(fn) && fn.body)
          follow(fn, '', ts.isBlock(fn.body) ? returnedExpressions(fn.body) : [fn.body as ts.Expression]);
      }

      if (!ts.isIdentifier(item)) continue;
      // In `{ cloneObject }` the name is the property; the variable is its value.
      const symbol = valueSymbol(item, checker);
      const declaration = symbol?.valueDeclaration;
      // `const { onSave } = props`: the member `onSave` of the object `props` holds.
      const member = declaration && destructuredMember(declaration, checker);
      // Reading a mock's state (`String(onSave.mock.calls.length)`) hands over a number, not the mock.
      const readsMockState = memberPath(item).includes('mock');

      if (readsMockState) continue;

      if (member && memberPath(item).length === 0) {
        containers.set(`${member.declaration.pos}:${member.name}`, {
          declaration: member.declaration,
          path: [member.name],
        });
        follow(
          member.declaration,
          member.name,
          memberValues(valuesOf(member.declaration, checker), [member.name]),
        );
      }
      const holding =
        declaration && ts.isVariableDeclaration(declaration) ? mockHolding(declaration, checker) : undefined;

      // Only the mock function itself is handed over, not one of its members (`onSave.name`).
      if (holding === 'mock' && memberPath(item).length === 0)
        mocks.add(declaration as ts.VariableDeclaration);

      if (holding === 'container' && declaration && ts.isVariableDeclaration(declaration)) {
        // `title={props.title}` hands over only `title`; `{...props}` or `props` hands over all of it, but the
        // properties a later attribute replaces.
        const path = memberPath(item);
        const replaced = item === literal && path.length === 0 ? [...except] : [];
        containers.set(`${ids.get(declaration) ?? declaration.pos}:${path.join('.')}:${replaced.join(',')}`, {
          declaration,
          path,
          ...(replaced.length > 0 ? { except: replaced } : {}),
        });
        follow(
          declaration,
          path.join('.'),
          memberValues(valuesOf(declaration, checker), path),
          new Set(replaced),
        );
      }

      // `renderHook((props) => useAutoSave(props), { initialProps: params })` calls the hook with `params`.
      const initialProps = declaration && renderHookInitialProps(declaration, checker);

      if (declaration && initialProps) follow(declaration, '', [initialProps]);

      // `const run = vi.spyOn(source, 'run'); wrap(source)`: the spy watches a method of what is passed.
      for (const spy of symbol ? (spiesOn(item.getSourceFile(), checker).get(symbol) ?? []) : [])
        mocks.add(spy);
    }
  }

  return { mocks: [...mocks], containers: [...containers.values()] };
}

/**
 * The values an invocation hands over (see `argumentsOf`). For a JSX element, props resolve in order: an attribute
 * written after a spread replaces that property of the spread, and a spread after an attribute may replace it, so
 * that attribute is not counted unless the spread's own properties are known not to include it.
 */
function handedValues(
  call: Invocation,
  checker: ts.TypeChecker,
): { expression: ts.Expression; except: Set<string> }[] {
  if (!isJsxInvocation(call))
    return argumentsOf(call).map((expression) => ({ expression, except: new Set() }));
  const attributes = call.attributes.properties;
  const values: { expression: ts.Expression; except: Set<string> }[] = [];
  const nameOf = (attribute: ts.JsxAttributeLike) =>
    ts.isJsxAttribute(attribute) && ts.isIdentifier(attribute.name) ? attribute.name.text : undefined;

  for (const [index, attribute] of attributes.entries()) {
    const later = attributes.slice(index + 1);

    if (ts.isJsxSpreadAttribute(attribute)) {
      const replaced = new Set(later.map(nameOf).filter((name): name is string => name !== undefined));
      let unknown = false;

      // A later spread replaces the members it supplies; one whose keys are not known may replace any.
      for (const other of later)
        if (ts.isJsxSpreadAttribute(other)) {
          const keys = spreadKeys(other.expression, checker);

          if (keys) for (const key of keys) replaced.add(key);
          else unknown = true;
        }

      if (!unknown) values.push({ expression: attribute.expression, except: replaced });
      continue;
    }
    const name = nameOf(attribute);
    const replacedBySpread = later.some(
      (other) =>
        ts.isJsxSpreadAttribute(other) &&
        (name === undefined || spreadKeys(other.expression, checker)?.has(name) !== false),
    );
    const value = attribute.initializer;

    if (!replacedBySpread && value && ts.isJsxExpression(value) && value.expression)
      values.push({ expression: value.expression, except: new Set() });
  }

  if (ts.isJsxOpeningElement(call))
    for (const child of call.parent.children)
      if (ts.isJsxExpression(child) && child.expression)
        values.push({ expression: child.expression, except: new Set() });

  return values;
}

/** The property names a spread value is known to have: an object literal, or a local initialised with one. */
function spreadKeys(expression: ts.Expression, checker: ts.TypeChecker): Set<string> | undefined {
  let value = skipParens(expression);

  if (ts.isIdentifier(value)) {
    const declaration = valueSymbol(value, checker)?.valueDeclaration;

    if (declaration && ts.isParameter(declaration)) return parameterKeys(declaration, checker);
    const initializer = variableInitializer(declaration);

    if (!initializer) return undefined;
    value = skipParens(initializer);
  }

  return objectKeys(value);
}

/**
 * The keys a helper's parameter can hold (`const renderDialog = (overrides = {}) => …`): those of its default and of
 * the object literals every call of the helper in the file passes. Unknown when any call passes something else.
 */
function parameterKeys(parameter: ts.ParameterDeclaration, checker: ts.TypeChecker): Set<string> | undefined {
  const fn = parameter.parent;
  const index = fn.parameters.indexOf(parameter);
  let current: ts.Node = fn;

  while (ts.isParenthesizedExpression(current.parent)) current = current.parent;
  const holder = current.parent;
  const name =
    ts.isFunctionDeclaration(fn) && fn.name
      ? fn.name
      : ts.isVariableDeclaration(holder) && holder.initializer === current && ts.isIdentifier(holder.name)
        ? holder.name
        : undefined;
  const symbol = name && checker.getSymbolAtLocation(name);

  if (!symbol) return undefined;
  const keys = new Set<string>();

  for (const reference of referencesOf(symbol, fn.getSourceFile(), checker)) {
    if (reference === name) continue;
    const call = reference.parent;

    if (!ts.isCallExpression(call) || call.expression !== reference) return undefined;
    const argument = call.arguments[index] ?? parameter.initializer;
    const found = argument ? objectKeys(skipParens(argument)) : new Set<string>();

    if (!found) return undefined;

    for (const key of found) keys.add(key);
  }

  return keys;
}

/** The property names of an object literal without spreads or computed names. */
function objectKeys(value: ts.Expression): Set<string> | undefined {
  if (!ts.isObjectLiteralExpression(value)) return undefined;
  const keys = new Set<string>();

  for (const property of value.properties) {
    if (ts.isSpreadAssignment(property)) return undefined;

    if (ts.isShorthandPropertyAssignment(property)) {
      keys.add(property.name.text);
      continue;
    }

    if (property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)))
      keys.add(property.name.text);
    else return undefined;
  }

  return keys;
}

/**
 * The object variable and member a destructured binding takes (`const { onSave } = props`, `{ onSave: save }`), when
 * that variable holds mocks.
 */
function destructuredMember(
  declaration: ts.Declaration,
  checker: ts.TypeChecker,
): { declaration: ts.VariableDeclaration; name: string } | undefined {
  if (
    !ts.isBindingElement(declaration) ||
    declaration.dotDotDotToken ||
    !ts.isObjectBindingPattern(declaration.parent)
  )
    return undefined;
  const holder = declaration.parent.parent;
  const property = declaration.propertyName ?? declaration.name;

  if (!ts.isVariableDeclaration(holder) || !holder.initializer || !ts.isIdentifier(property))
    return undefined;
  const source = skipParens(holder.initializer);
  const object = ts.isIdentifier(source) ? checker.getSymbolAtLocation(source)?.valueDeclaration : undefined;

  return object && ts.isVariableDeclaration(object) && mockHolding(object, checker) !== undefined
    ? { declaration: object, name: property.text }
    : undefined;
}

/** The plain member path read below an identifier: `props.a.b` gives `['a', 'b']`; a computed member ends it. */
function memberPath(identifier: ts.Identifier): string[] {
  const path: string[] = [];
  let current: ts.Node = identifier;

  while (
    (ts.isPropertyAccessExpression(current.parent) || ts.isElementAccessExpression(current.parent)) &&
    current.parent.expression === current
  ) {
    const name = memberName(current.parent);

    if (name === undefined) break;
    path.push(name);
    current = current.parent;
  }

  return path;
}

/**
 * The values below a member path of what a variable is given: in `{ current: editor }`, `current` is `editor`. A value
 * whose shape is not an object literal is kept whole.
 */
function memberValues(values: ts.Expression[], path: string[]): ts.Expression[] {
  if (path.length === 0) return values;
  const [name, ...rest] = path;

  return values.flatMap((value) => {
    const object = skipParens(value);

    if (!ts.isObjectLiteralExpression(object)) return [value];
    const found = object.properties.flatMap((property) =>
      ts.isSpreadAssignment(property)
        ? [property.expression]
        : property.name && ts.isIdentifier(property.name) && property.name.text === name
          ? ts.isPropertyAssignment(property)
            ? [property.initializer]
            : ts.isShorthandPropertyAssignment(property)
              ? [property.name]
              : []
          : [],
    );

    return memberValues(found, rest);
  });
}

/**
 * The `initialProps` a parameter of a Testing Library `renderHook` callback receives: in
 * `renderHook((props) => useHook(props), { initialProps: params })`, `props` is `params`.
 */
function renderHookInitialProps(
  declaration: ts.Declaration,
  checker: ts.TypeChecker,
): ts.Expression | undefined {
  const callback = declaration.parent;

  if (!ts.isParameter(declaration) || !isFunction(callback) || callback.parameters[0] !== declaration)
    return undefined;
  const call = callback.parent;

  if (!ts.isCallExpression(call) || call.arguments[0] !== callback) return undefined;

  if (testingLibraryMember(call.expression, checker) !== 'renderHook') return undefined;
  const options = call.arguments[1] && skipParens(call.arguments[1]);

  if (!options || !ts.isObjectLiteralExpression(options)) return undefined;

  for (const property of options.properties) {
    if (property.name && ts.isIdentifier(property.name) && property.name.text === 'initialProps') {
      if (ts.isPropertyAssignment(property)) return property.initializer;

      if (ts.isShorthandPropertyAssignment(property)) return property.name;
    }
  }

  return undefined;
}

/** The values a variable is given: its initializer, or what it is assigned (a `let` set in a hook). */
function valuesOf(declaration: ts.VariableDeclaration, checker: ts.TypeChecker): ts.Expression[] {
  if (declaration.initializer) return [declaration.initializer];

  if (!ts.isIdentifier(declaration.name)) return [];
  const symbol = checker.getSymbolAtLocation(declaration.name);

  return symbol ? assignmentsTo(symbol, declaration.getSourceFile(), checker) : [];
}

/** Whether a variable holds a mock of the test runner (see `mockHolding`). */
function holdsMock(declaration: ts.VariableDeclaration, checker: ts.TypeChecker): boolean {
  return mockHolding(declaration, checker) === 'mock';
}

const mockHoldingCache = new WeakMap<ts.VariableDeclaration, 'mock' | 'container' | null>();
const deciding = new Set<ts.VariableDeclaration>();
let cycleSeen = false;

/**
 * What a variable holds: a mock of the test runner (`const onSave = vi.fn()`, or a `let` only ever assigned mocks in a hook), an
 * object or array holding mocks (`{ onSave: vi.fn() }`, what a local `createProps()` returns), or neither.
 */
function mockHolding(
  declaration: ts.VariableDeclaration,
  checker: ts.TypeChecker,
): 'mock' | 'container' | undefined {
  const cached = mockHoldingCache.get(declaration);

  if (cached !== undefined) return cached ?? undefined;

  // Cycles (`a = { b }; b = { a }`) see a variable being decided as holding nothing. What is decided meanwhile
  // depends on that guess, so it is not kept; the variable the cycle started from is decided in full.
  if (deciding.has(declaration)) {
    cycleSeen = true;
    provisionalAnswers++;

    return undefined;
  }
  deciding.add(declaration);
  const outerCycle = cycleSeen;
  cycleSeen = false;
  const kinds = valuesOf(declaration, checker).map((value) => mockValue(value, checker, 0));
  const result =
    kinds.length > 0 && kinds.every((kind) => kind === 'mock')
      ? 'mock'
      : kinds.some((kind) => kind !== undefined)
        ? 'container'
        : undefined;
  deciding.delete(declaration);

  if (!cycleSeen || deciding.size === 0) mockHoldingCache.set(declaration, result ?? null);
  cycleSeen = outerCycle || (cycleSeen && deciding.size > 0);

  return result;
}

/** Whether an expression makes a mock of the test runner, or an object or array holding one (see `mockHolding`). */
function mockValue(
  expression: ts.Expression,
  checker: ts.TypeChecker,
  depth: number,
): 'mock' | 'container' | undefined {
  const value = skipParens(expression);

  if (depth > 5) return undefined;

  if (isMockCreation(value, checker)) return 'mock';
  const inner = (item: ts.Expression) => mockValue(item, checker, depth + 1);
  const holds = (items: ts.Expression[]) =>
    items.some((item) => inner(item) !== undefined) ? 'container' : undefined;

  if (ts.isObjectLiteralExpression(value))
    return holds(
      value.properties.flatMap((property) =>
        ts.isPropertyAssignment(property)
          ? [property.initializer]
          : ts.isShorthandPropertyAssignment(property)
            ? [property.name]
            : ts.isSpreadAssignment(property)
              ? [property.expression]
              : [],
      ),
    );

  if (ts.isArrayLiteralExpression(value))
    return holds(
      value.elements.map((element) => (ts.isSpreadElement(element) ? element.expression : element)),
    );

  if (ts.isIdentifier(value)) {
    const declaration = valueSymbol(value, checker)?.valueDeclaration;

    return declaration && ts.isVariableDeclaration(declaration)
      ? mockHolding(declaration, checker)
      : undefined;
  }

  if (!ts.isCallExpression(value)) return undefined;
  // A cast helper that hands back what it is given (`asMock(vi.fn())`).
  const passed = passthroughArgument(value, checker);

  if (passed) return inner(passed);
  // What a local factory returns (`const createProps = () => ({ onSave: vi.fn() })`).
  const fn = localFunction(skipParens(value.expression), checker);

  if (!fn || !isFunctionLike(fn) || !fn.body) return undefined;
  const kinds = (ts.isBlock(fn.body) ? returnedExpressions(fn.body) : [fn.body as ts.Expression]).map(inner);

  return kinds.length > 0 && kinds.every((kind) => kind === 'mock')
    ? 'mock'
    : kinds.some((kind) => kind !== undefined)
      ? 'container'
      : undefined;
}

/**
 * The argument a call hands back unchanged: the callee only returns one of its parameters, possibly cast
 * (`function asMock<T>(fn: Mock): T { return fn as unknown as T; }`).
 */
function passthroughArgument(call: ts.CallExpression, checker: ts.TypeChecker): ts.Expression | undefined {
  let symbol = checker.getSymbolAtLocation(skipParens(call.expression));

  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  const declaration = symbol?.declarations?.[0];
  const fn =
    declaration && ts.isVariableDeclaration(declaration) && declaration.initializer
      ? skipParens(declaration.initializer)
      : declaration;

  if (!fn || !isFunctionLike(fn) || !fn.body || fn.getSourceFile().isDeclarationFile) return undefined;
  const returned = ts.isBlock(fn.body) ? returnedExpressions(fn.body) : [fn.body as ts.Expression];
  const indexes = new Set(
    returned.map((item) => {
      const value = skipParens(item);

      return ts.isIdentifier(value)
        ? fn.parameters.findIndex(
            (parameter) =>
              ts.isIdentifier(parameter.name) &&
              checker.getSymbolAtLocation(parameter.name) === checker.getSymbolAtLocation(value),
          )
        : -1;
    }),
  );

  if (indexes.size !== 1) return undefined;
  const [index] = [...indexes];

  return index !== undefined && index >= 0 ? call.arguments[index] : undefined;
}

const spiesCache = new WeakMap<ts.SourceFile, Map<ts.Symbol, ts.VariableDeclaration[]>>();

/** The variables of a file holding `vi.spyOn(object, …)`, by the variable `object` names. */
function spiesOn(source: ts.SourceFile, checker: ts.TypeChecker): Map<ts.Symbol, ts.VariableDeclaration[]> {
  const cached = spiesCache.get(source);
  if (cached) return cached;
  const spies = new Map<ts.Symbol, ts.VariableDeclaration[]>();

  for (const node of descendants(source)) {
    if (!ts.isVariableDeclaration(node) || !node.initializer) continue;
    let spy = skipParens(node.initializer);

    // Configured further: `vi.spyOn(o, 'm').mockReturnValue(1)`.
    while (
      ts.isCallExpression(spy) &&
      mockCall(spy, checker) !== 'spy' &&
      ts.isPropertyAccessExpression(spy.expression)
    )
      spy = skipParens(spy.expression.expression);
    const watched =
      ts.isCallExpression(spy) && mockCall(spy, checker) === 'spy' ? spy.arguments[0] : undefined;
    const symbol = watched && ts.isIdentifier(watched) ? checker.getSymbolAtLocation(watched) : undefined;

    if (symbol && symbol.valueDeclaration?.getSourceFile() === source)
      spies.set(symbol, [...(spies.get(symbol) ?? []), node]);
  }
  spiesCache.set(source, spies);

  return spies;
}

/**
 * Whether code outside a test body runs before it as shared setup: at module or describe level, or in a
 * `beforeEach`/`beforeAll` hook, of describes that enclose the body. Code in another test, in an unrelated
 * describe or in a function that is only defined there does not.
 */
function runsBefore(node: ts.Node, body: ts.Node | undefined): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (!isFunctionLike(current)) continue;
    const call = current.parent;

    if (!call || !ts.isCallExpression(call)) return false;
    const suite = describeRegistration(call);

    if (suite?.callback === current) {
      // Without a body: whether the code is shared setup of some describe at all.
      if (body && !contains(current, body)) return false;
      continue;
    }
    const hook = ts.isIdentifier(call.expression) ? call.expression.text : undefined;

    if (hook === undefined || !runner.setup.has(hook)) return false;
  }

  return true;
}

/**
 * Whether `node` is the handler of `new Proxy(target, handler)`: its traps run whenever whoever receives the proxy
 * uses it, so they are handed over with the proxy.
 */
function isProxyHandler(invocation: ts.CallExpression | ts.NewExpression, node: ts.Node): boolean {
  return (
    ts.isNewExpression(invocation) &&
    ts.isIdentifier(invocation.expression) &&
    invocation.expression.text === 'Proxy' &&
    invocation.arguments?.[1] === node
  );
}

/** Variables declared outside a callback that it assigns (`x = …`, `x.y = …`) or mutates (`x.push(…)`). */
function writtenOuterIdentifiers(callback: ts.Node, checker: ts.TypeChecker): ts.Identifier[] {
  const rootOf = (expression: ts.Expression): ts.Identifier | undefined => {
    let current = skipParens(expression);

    while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current))
      current = skipParens(current.expression);

    return ts.isIdentifier(current) ? current : undefined;
  };
  const written: ts.Identifier[] = [];

  for (const node of descendants(callback)) {
    let target: ts.Identifier | undefined;

    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    )
      target = rootOf(node.left);
    else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression))
      target = rootOf(node.expression.expression);
    else if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
    )
      target = rootOf(node.operand);
    const declaration = target && checker.getSymbolAtLocation(target)?.valueDeclaration;

    if (
      target &&
      declaration?.getSourceFile() === callback.getSourceFile() &&
      !contains(callback, declaration)
    )
      written.push(target);
  }

  return written;
}

/** Expressions a function body returns or yields, not those of functions nested in it. */
function returnedExpressions(body: ts.Block): ts.Expression[] {
  const found: ts.Expression[] = [];
  const visit = (node: ts.Node) => {
    if (isFunctionLike(node)) return;

    if (ts.isReturnStatement(node) && node.expression) found.push(node.expression);

    // A generator hands out what it yields (`yield f(x)`, or every value of `yield* values`).
    if (ts.isYieldExpression(node) && node.expression) found.push(node.expression);
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(body, visit);

  return found;
}

/** Right-hand sides of `name = value` anywhere in the file, for a `let` set in a hook. */
function assignmentsTo(symbol: ts.Symbol, source: ts.SourceFile, checker: ts.TypeChecker): ts.Expression[] {
  let assignments = assignmentsCache.get(source);

  if (!assignments) {
    // Every `name = value` of the file at once: looking them up per variable would walk the file each time.
    const found = new Map<ts.Symbol, ts.Expression[]>();

    for (const node of descendants(source)) {
      if (
        !ts.isBinaryExpression(node) ||
        node.operatorToken.kind !== ts.SyntaxKind.EqualsToken ||
        !ts.isIdentifier(node.left)
      )
        continue;
      const target = checker.getSymbolAtLocation(node.left);

      if (target) {
        const list = found.get(target);

        if (list) list.push(node.right);
        else found.set(target, [node.right]);
      }
    }
    assignments = found;
    assignmentsCache.set(source, assignments);
  }

  return assignments.get(symbol) ?? [];
}

const assignmentsCache = new WeakMap<ts.SourceFile, Map<ts.Symbol, ts.Expression[]>>();

function visitTests(
  source: ts.SourceFile,
  suitePath: string[],
  inheritedModifiers: TestCaseType['modifiers'],
  file: string,
  mocks: MockRecord[],
  ctx: Ctx,
  output: TestCaseType[],
): void {
  // `inexact`: why the titles on the way to a node do not make up the full name the runner reports (see
  // `TestCase.inexactName`). A suite title that is not a literal is still left out of `suitePath`, as before, so
  // that test ids stay the same; the reason is recorded instead.
  const walk = (
    node: ts.Node,
    currentSuite: string[],
    currentModifiers: TestCaseType['modifiers'],
    inexact: TestCaseType['inexactName'],
    conditional: boolean,
    table: number[],
    // Vitest options of the test or an enclosing suite that could not be read: they may hold `only`.
    optionsUnknown: boolean,
    // A table of the test or an enclosing suite is empty as written (`it.each([])`): no test is registered.
    emptyTable: boolean,
    // Of `currentModifiers`, `skip` and `todo` set only by an enclosing suite's options (`describe('s', { skip: true },
    // …)`), not by a chain (`describe.skip`).
    fromOptions: TestCaseType['modifiers'] = [],
  ) => {
    /**
     * The modifiers of a registration under the inherited ones, whether it registers on a condition, and the
     * modifiers set only by options from there on. A `skip` or `todo` that only enclosing suites' options set, cleared
     * by the registration's own options (`it('x', { skip: false }, …)`), is not known to hold: Vitest 5 still skips
     * the test with its suite, but a runner that merges the suite's options into the test's would run it. Then the
     * registration counts as one that may or may not run.
     */
    const inherit = (registration: Registration, chained: TestCaseType['modifiers']) => {
      const { cleared } = registrationOptions(node as ts.CallExpression);
      const overridden = fromOptions.filter((modifier) => cleared.includes(modifier));
      const modifiers = [...new Set([...currentModifiers, ...registration.modifiers])].filter(
        (modifier) => !overridden.includes(modifier) || registration.modifiers.includes(modifier),
      );
      const ownOptions = registration.modifiers.filter(
        (modifier) => (modifier === 'skip' || modifier === 'todo') && !chained.includes(modifier),
      );
      const nextFromOptions = [
        ...new Set([...fromOptions.filter((modifier) => !overridden.includes(modifier)), ...ownOptions]),
      ].filter((modifier) => !chained.includes(modifier));

      return { modifiers, uncertain: overridden.length > 0, fromOptions: nextFromOptions };
    };

    if (ts.isCallExpression(node)) {
      const describe = describeRegistration(node);

      if (describe) {
        const name = describe.name;
        const callback = callbackArgument(node);
        const inherited = inherit(describe, plainDescribeRegistration(node)?.modifiers ?? []);

        if (name !== undefined && callback && isFunction(callback)) {
          const childModifiers = inherited.modifiers;
          const childConditional = conditional || inherited.uncertain || conditionalRegistration(node);
          const childTable = describe.modifiers.includes('each')
            ? [...table, tableEntry(node, currentSuite.length)]
            : table;
          const childOptionsUnknown = optionsUnknown || registrationOptions(node).unknown;
          ts.forEachChild(callback, (child) =>
            walk(
              child,
              [...currentSuite, name],
              childModifiers,
              inexact,
              childConditional,
              childTable,
              childOptionsUnknown,
              emptyTable || emptyTableRegistration(node),
              inherited.fromOptions,
            ),
          );

          return;
        }

        if (name === undefined) {
          // Its modifiers still apply to what it registers (`describe.skip(title, …)` skips its tests,
          // `describe.only(title, …)` focuses them), but not `each`: its table title is not in the suite path.
          const childModifiers = inherited.modifiers.filter(
            (modifier) => modifier !== 'each' || currentModifiers.includes('each'),
          );
          ts.forEachChild(node, (child) =>
            walk(
              child,
              currentSuite,
              childModifiers,
              inexact ?? 'dynamic_suite',
              conditional || inherited.uncertain || conditionalRegistration(node),
              table,
              optionsUnknown || registrationOptions(node).unknown,
              emptyTable || emptyTableRegistration(node),
              inherited.fromOptions,
            ),
          );

          return;
        }
      }
      const info = testRegistration(node);

      if (info) {
        const inherited = inherit(info, plainTestRegistration(node)?.modifiers ?? []);
        output.push(
          analyzeTest(
            node,
            { ...info, modifiers: inherited.modifiers },
            currentSuite,
            file,
            mocks,
            ctx,
            inexact,
            conditional || inherited.uncertain || conditionalRegistration(node),
            info.modifiers.includes('each') ? [...table, tableEntry(node, currentSuite.length)] : table,
            optionsUnknown || registrationOptions(node).unknown,
            emptyTable || emptyTableRegistration(node),
          ),
        );

        return;
      }
    }
    const inner = ts.isFunctionLike(node) ? (inexact ?? 'registered_in_function') : inexact;
    const innerConditional =
      conditional ||
      ts.isIfStatement(node) ||
      ts.isConditionalExpression(node) ||
      ts.isIterationStatement(node, false) ||
      ts.isSwitchStatement(node) ||
      ts.isTryStatement(node) ||
      (ts.isBinaryExpression(node) &&
        [
          ts.SyntaxKind.AmpersandAmpersandToken,
          ts.SyntaxKind.BarBarToken,
          ts.SyntaxKind.QuestionQuestionToken,
        ].includes(node.operatorToken.kind));
    ts.forEachChild(node, (child) =>
      walk(
        child,
        currentSuite,
        currentModifiers,
        inner,
        innerConditional,
        table,
        optionsUnknown,
        emptyTable,
        fromOptions,
      ),
    );
  };
  walk(source, suitePath, inheritedModifiers, undefined, false, [], false, false);
}

/**
 * A title position the runner formats for each row, as `walk` carries it: written `-(position + 1)` when the rows
 * come from a tagged template table (`it.each\`a | b\`(title, …)`), which Jest formats differently (see
 * `TestCase.templateTableTitles`).
 */
function tableEntry(node: ts.CallExpression, position: number): number {
  return ts.isTaggedTemplateExpression(node.expression) ? -(position + 1) : position;
}

/**
 * Exports of `module` that only describe modules and load none. Every other export loads or runs code in some way
 * (`Module._load`, `Module.prototype.require`, `register`, `syncBuiltinESMExports`, …).
 */
const MODULE_DATA_EXPORTS = new Set(['builtinModules', 'isBuiltin']);

/** Whether a module name is `module` (`node:module`), which can load other modules. */
const isModuleModule = (name: string) => name === 'module' || name === 'node:module';

/**
 * The `require` functions a module makes with `createRequire` (from `module` or `node:module`, by name, alias or
 * namespace): each call with a literal module name is handed to `load`; a call with any other argument, a
 * `createRequire` whose result is not kept in a name, or any other use of such a function, to `unknown`. Any export
 * of `module` other than `createRequire` and those in `MODULE_DATA_EXPORTS` (`Module._load('node:vm')`) is handed to
 * `unknown` too, however the module is obtained.
 */
function requiresCreated(source: ts.SourceFile, load: (name: string) => void, unknown: () => void): void {
  const named = new Set<string>();
  const namespaces = new Set<string>();
  /** An export of `module` taken by name: `createRequire` is followed, data exports are harmless. */
  const takeExport = (exported: string, local: ts.BindingName | ts.Identifier) => {
    if (exported === 'createRequire') {
      if (ts.isIdentifier(local)) named.add(local.text);
      else unknown();
    } else if (!MODULE_DATA_EXPORTS.has(exported)) unknown();
  };

  for (const statement of source.statements) {
    // `import Module = require('module')`.
    if (
      ts.isImportEqualsDeclaration(statement) &&
      !statement.isTypeOnly &&
      ts.isExternalModuleReference(statement.moduleReference) &&
      ts.isStringLiteralLike(statement.moduleReference.expression) &&
      isModuleModule(statement.moduleReference.expression.text)
    ) {
      namespaces.add(statement.name.text);
      continue;
    }

    // `export { Module } from 'module'`, `export * from 'module'` hand its exports to other modules.
    if (
      ts.isExportDeclaration(statement) &&
      !statement.isTypeOnly &&
      statement.moduleSpecifier &&
      ts.isStringLiteralLike(statement.moduleSpecifier) &&
      isModuleModule(statement.moduleSpecifier.text)
    ) {
      const clause = statement.exportClause;

      if (
        !clause ||
        !ts.isNamedExports(clause) ||
        clause.elements.some(
          (element) =>
            !element.isTypeOnly && !MODULE_DATA_EXPORTS.has((element.propertyName ?? element.name).text),
        )
      )
        unknown();
      continue;
    }

    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      !isModuleModule(statement.moduleSpecifier.text)
    )
      continue;
    const clause = statement.importClause;

    if (!clause || clause.isTypeOnly) continue;

    if (clause.name) namespaces.add(clause.name.text);
    const bindings = clause.namedBindings;

    if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    else if (bindings)
      for (const element of bindings.elements)
        if (!element.isTypeOnly) takeExport((element.propertyName ?? element.name).text, element.name);
  }

  // The same module obtained at run time: with CommonJS (`const { createRequire } = require('node:module')`,
  // `const m = require('module')`, `require('module').createRequire(…)`), with `process.getBuiltinModule('module')`,
  // or awaited from a dynamic import (`const { createRequire } = await import('node:module')`,
  // `(await import('module')).createRequire(…)`).
  const loadsModule = (call: ts.CallExpression): boolean => {
    const callee = skipParens(call.expression);
    const argument = call.arguments[0];

    return (
      (call.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(callee) && callee.text === 'require') ||
        getsBuiltinModule(callee)) &&
      argument !== undefined &&
      ts.isStringLiteralLike(argument) &&
      isModuleModule(argument.text)
    );
  };
  /** Whether an expression is the module object: a call that loads it, or a dynamic import of it awaited. */
  const requiresModule = (node: ts.Node): boolean => {
    const value = ts.isExpression(node) ? skipParens(node) : node;

    if (ts.isAwaitExpression(value)) {
      const awaited = skipParens(value.expression);

      return (
        ts.isCallExpression(awaited) &&
        awaited.expression.kind === ts.SyntaxKind.ImportKeyword &&
        loadsModule(awaited)
      );
    }

    return (
      ts.isCallExpression(value) &&
      value.expression.kind !== ts.SyntaxKind.ImportKeyword &&
      loadsModule(value)
    );
  };
  /** The node a value stands as, through parentheses. */
  const outermost = (node: ts.Node): ts.Node => {
    let current = node;

    while (ts.isParenthesizedExpression(current.parent)) current = current.parent;

    return current;
  };

  // A dynamic import of the module used other than awaited (`import('module').then(…)`) is not followed.
  for (const node of descendants(source))
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      loadsModule(node) &&
      !ts.isAwaitExpression(outermost(node).parent)
    )
      unknown();
  const moduleObjects = descendants(source).filter(
    (node) => (ts.isCallExpression(node) || ts.isAwaitExpression(node)) && requiresModule(node),
  ) as ts.Expression[];
  /** A member read on the module object: `createRequire` called, or a data export; anything else is not followed. */
  const moduleMember = (access: ts.PropertyAccessExpression | ts.ElementAccessExpression) => {
    const member = memberName(access);

    if (member === 'createRequire') {
      if (!(ts.isCallExpression(access.parent) && access.parent.expression === access)) unknown();
    } else if (member === undefined || !MODULE_DATA_EXPORTS.has(member)) unknown();
  };

  for (const object of moduleObjects) {
    const call = outermost(object);
    const parent = call.parent;

    if (ts.isVariableDeclaration(parent) && parent.initializer === call) {
      if (ts.isIdentifier(parent.name)) namespaces.add(parent.name.text);
      else if (ts.isObjectBindingPattern(parent.name))
        for (const element of parent.name.elements) {
          const key = element.propertyName ?? element.name;

          if (element.dotDotDotToken || (!ts.isIdentifier(key) && !ts.isStringLiteral(key))) unknown();
          else takeExport(key.text, element.name);
        }
      else unknown();
    } else if (
      !(
        (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
        parent.expression === call
      )
    )
      unknown();
    else moduleMember(parent);
  }

  if (named.size === 0 && namespaces.size === 0 && moduleObjects.length === 0) return;
  const makesRequire = (call: ts.CallExpression): boolean => {
    const callee = skipParens(call.expression);

    if (ts.isIdentifier(callee)) return named.has(callee.text);

    if (!(ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee))) return false;
    const object = skipParens(callee.expression);

    return (
      memberName(callee) === 'createRequire' &&
      ((ts.isIdentifier(object) && namespaces.has(object.text)) || requiresModule(object))
    );
  };
  const loaders = new Set<string>();
  const loaded = (call: ts.CallExpression) => {
    const argument = call.arguments[0];

    if (argument && ts.isStringLiteralLike(argument)) load(argument.text);
    else unknown();
  };

  for (const node of descendants(source)) {
    if (!ts.isCallExpression(node) || !makesRequire(node)) continue;
    const parent = node.parent;

    if (ts.isVariableDeclaration(parent) && parent.initializer === node && ts.isIdentifier(parent.name))
      loaders.add(parent.name.text);
    // `createRequire(url)('x')`.
    else if (ts.isCallExpression(parent) && parent.expression === node) loaded(parent);
    else unknown();
  }

  for (const node of descendants(source)) {
    if (!ts.isIdentifier(node)) continue;
    const parent = node.parent;

    if (loaders.has(node.text)) {
      if (ts.isVariableDeclaration(parent) && parent.name === node) continue;

      if (ts.isCallExpression(parent) && parent.expression === node) loaded(parent);
      else unknown();
      continue;
    }

    // `createRequire` itself, or the module object that has it, used other than to call it (`const cr = createRequire`).
    if (named.has(node.text)) {
      if (ts.isImportSpecifier(parent) || (ts.isBindingElement(parent) && parent.name === node)) continue;

      if (!(ts.isCallExpression(parent) && parent.expression === node)) unknown();
    } else if (namespaces.has(node.text)) {
      if (
        ts.isImportClause(parent) ||
        ts.isNamespaceImport(parent) ||
        (ts.isVariableDeclaration(parent) && parent.name === node)
      )
        continue;
      const member =
        (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
        parent.expression === node
          ? memberName(parent)
          : undefined;

      if (member === undefined) unknown();
      else moduleMember(parent as ts.PropertyAccessExpression | ts.ElementAccessExpression);
    }
  }
}

/**
 * Whether a module obtains `require` in a way it is not followed: `require` used other than to call it with a
 * module name (or `require.resolve(...)`, which loads nothing) — an alias, `.call`, passing it on; a `.require` member
 * of anything (`module.require`, `process.mainModule.require`); the CommonJS `module` other than `module.exports`;
 * `process.mainModule`.
 */
function requireEscapes(source: ts.SourceFile, declaredLocally: (node: ts.Identifier) => boolean): boolean {
  for (const node of descendants(source)) {
    if (
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      memberName(node) === 'require'
    )
      return true;

    if (!ts.isIdentifier(node)) continue;
    const parent = node.parent;

    // Names that are not references.
    if (
      (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
      (ts.isPropertyAssignment(parent) && parent.name === node) ||
      ts.isImportSpecifier(parent) ||
      ts.isImportClause(parent) ||
      ts.isNamespaceImport(parent) ||
      ((ts.isVariableDeclaration(parent) ||
        ts.isParameter(parent) ||
        ts.isFunctionDeclaration(parent) ||
        ts.isBindingElement(parent) ||
        ts.isMethodDeclaration(parent) ||
        ts.isPropertyDeclaration(parent)) &&
        parent.name === node)
    )
      continue;

    if (node.text === 'require') {
      const called = ts.isCallExpression(parent) && parent.expression === node;
      const resolving =
        ts.isPropertyAccessExpression(parent) &&
        parent.expression === node &&
        parent.name.text === 'resolve' &&
        ts.isCallExpression(parent.parent) &&
        parent.parent.expression === parent;

      if (!called && !resolving) return true;
    } else if (node.text === 'module' && !declaredLocally(node)) {
      if (
        !(
          ts.isPropertyAccessExpression(parent) &&
          parent.expression === node &&
          parent.name.text === 'exports'
        )
      )
        return true;
    } else if (
      node.text === 'process' &&
      (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
      parent.expression === node &&
      memberName(parent) === 'mainModule'
    )
      return true;
  }

  return false;
}

/**
 * Members of `process` that neither run source text nor load code: its data, its streams and events, timers and
 * exit. `getBuiltinModule` is followed apart (see `getsBuiltinModule`). Any other member (`binding('contextify')`,
 * `_linkedBinding`, `dlopen`, `mainModule`, …) may run or load code that is not followed.
 */
const PROCESS_MEMBERS = new Set([
  'abort',
  'addListener',
  'allowedNodeEnvironmentFlags',
  'arch',
  'argv',
  'argv0',
  'chdir',
  'config',
  'cpuUsage',
  'cwd',
  'emit',
  'emitWarning',
  'env',
  'execArgv',
  'execPath',
  'exit',
  'exitCode',
  'features',
  'getBuiltinModule',
  'hrtime',
  'listenerCount',
  'listeners',
  'memoryUsage',
  'nextTick',
  'off',
  'on',
  'once',
  'pid',
  'platform',
  'ppid',
  'prependListener',
  'prependOnceListener',
  'release',
  'removeAllListeners',
  'removeListener',
  'resourceUsage',
  'stderr',
  'stdin',
  'stdout',
  'title',
  'umask',
  'uptime',
  'version',
  'versions',
]);

/** Whether a module name is `process` (`node:process`). */
const isProcessModule = (name: string) => name === 'process' || name === 'node:process';

/**
 * Whether a module uses `process` (the global, or the `process` module however it is obtained: imported by default,
 * as a namespace or by name, required, or from `getBuiltinModule` or an awaited dynamic import) other than through
 * the members in `PROCESS_MEMBERS` or under `typeof`: another member, a computed one, or the object itself as a value
 * (an alias, an argument, a re-export).
 */
function processEscapes(source: ts.SourceFile, declaredLocally: (node: ts.Identifier) => boolean): boolean {
  const names = new Set<string>();
  /** Whether a pattern takes only members in `PROCESS_MEMBERS`, by name. */
  const harmlessPattern = (pattern: ts.BindingName): boolean =>
    ts.isObjectBindingPattern(pattern) &&
    pattern.elements.every((element) => {
      const key = element.propertyName ?? element.name;

      return (
        !element.dotDotDotToken &&
        (ts.isIdentifier(key) || ts.isStringLiteral(key)) &&
        PROCESS_MEMBERS.has(key.text)
      );
    });
  /** Whether a use of the process object is harmless; a name it is held in is tracked in turn. */
  const harmlessUse = (node: ts.Expression): boolean => {
    let current: ts.Node = node;

    while (
      ts.isParenthesizedExpression(current.parent) ||
      ts.isAsExpression(current.parent) ||
      ts.isNonNullExpression(current.parent) ||
      ts.isSatisfiesExpression(current.parent)
    )
      current = current.parent;
    const parent = current.parent;

    if (
      (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
      parent.expression === current
    )
      return PROCESS_MEMBERS.has(memberName(parent) ?? '');

    if (ts.isTypeOfExpression(parent)) return true;

    if (ts.isVariableDeclaration(parent) && parent.initializer === current) {
      if (harmlessPattern(parent.name)) return true;

      if (ts.isIdentifier(parent.name) && (ts.getCombinedNodeFlags(parent) & ts.NodeFlags.Const) !== 0) {
        names.add(parent.name.text);

        return true;
      }
    }

    return false;
  };

  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;

      if (!ts.isStringLiteral(statement.moduleSpecifier) || !isProcessModule(statement.moduleSpecifier.text))
        continue;

      if (!clause || clause.isTypeOnly) continue;

      if (clause.name) names.add(clause.name.text);
      const bindings = clause.namedBindings;

      if (bindings && ts.isNamespaceImport(bindings)) names.add(bindings.name.text);
      else if (bindings)
        for (const element of bindings.elements)
          if (!element.isTypeOnly && !PROCESS_MEMBERS.has((element.propertyName ?? element.name).text))
            return true;
    } else if (
      ts.isImportEqualsDeclaration(statement) &&
      ts.isExternalModuleReference(statement.moduleReference) &&
      ts.isStringLiteralLike(statement.moduleReference.expression) &&
      isProcessModule(statement.moduleReference.expression.text)
    )
      names.add(statement.name.text);
    else if (
      ts.isExportDeclaration(statement) &&
      !statement.isTypeOnly &&
      statement.moduleSpecifier &&
      ts.isStringLiteralLike(statement.moduleSpecifier) &&
      isProcessModule(statement.moduleSpecifier.text)
    )
      return true;
  }

  for (const node of descendants(source)) {
    // The `process` module obtained at run time: `require('process')`, `getBuiltinModule('process')`,
    // `await import('node:process')`.
    if (ts.isCallExpression(node)) {
      const callee = skipParens(node.expression);
      const argument = node.arguments[0];

      if (
        argument &&
        ts.isStringLiteralLike(argument) &&
        isProcessModule(argument.text) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(callee) && callee.text === 'require') ||
          getsBuiltinModule(callee))
      ) {
        let value: ts.Expression = node;

        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          let current: ts.Node = node;

          while (ts.isParenthesizedExpression(current.parent)) current = current.parent;

          if (!ts.isAwaitExpression(current.parent)) return true;
          value = current.parent;
        }

        if (!harmlessUse(value)) return true;
      }
    }
  }

  for (const node of descendants(source)) {
    if (!ts.isIdentifier(node)) continue;
    const parent = node.parent;

    // Names that are not references.
    if (
      (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
      (ts.isPropertyAssignment(parent) && parent.name === node) ||
      ts.isImportSpecifier(parent) ||
      ts.isImportClause(parent) ||
      ts.isNamespaceImport(parent) ||
      ts.isImportEqualsDeclaration(parent) ||
      ts.isTypeQueryNode(parent) ||
      ts.isQualifiedName(parent) ||
      ts.isTypeReferenceNode(parent) ||
      ((ts.isVariableDeclaration(parent) ||
        ts.isParameter(parent) ||
        ts.isFunctionDeclaration(parent) ||
        ts.isBindingElement(parent) ||
        ts.isMethodDeclaration(parent) ||
        ts.isPropertyDeclaration(parent)) &&
        parent.name === node)
    )
      continue;
    const tracked = names.has(node.text) || (node.text === 'process' && !declaredLocally(node));

    if (tracked && !harmlessUse(node)) return true;
  }

  return false;
}

/**
 * Whether a `spyOn(target, name)` call may replace the runner's own API: its target is, or is reached from, a runner
 * export, its namespace, a global object (`globalThis`, which holds the runner's globals), or anything not written as
 * a name or plain data (a call's result, a computed value). A spy on other objects (`console`, local data) replaces
 * only what the inventory does not read as the runner's.
 */
function spiesOnRunner(call: ts.CallExpression): boolean {
  const target = call.arguments[0];

  if (target === undefined || ts.isSpreadElement(target)) return true;
  let root = skipParens(target);

  while (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root))
    root = skipParens(root.expression);

  if (ts.isObjectLiteralExpression(root) || ts.isArrayLiteralExpression(root)) return false;

  if (!ts.isIdentifier(root)) return true;

  if (GLOBAL_OBJECTS.has(root.text)) return true;
  const name = runnerName(root);

  if (name === NAMESPACE) return true;
  const export_ = name.split('.')[0] ?? name;

  return (
    runner.tests.has(export_) ||
    runner.suites.has(export_) ||
    runner.hooks.has(export_) ||
    runner.expect.has(export_) ||
    runner.typeLevel.has(export_) ||
    runner.assertObjects.has(export_) ||
    runner.mockObjects.has(export_)
  );
}

/** Members of the runner's mock object that load the module named by their first argument. */
const MODULE_LOADERS = new Set([
  'mock',
  'doMock',
  'unstable_mockModule',
  'setMock',
  'importActual',
  'importMock',
  'requireActual',
  'requireMock',
  'createMockFromModule',
]);

/**
 * The module names a file passes to the runner's mock API that loads them (`vi.mock('./x.js')`,
 * `vi.importActual('./x.js')`, `jest.requireActual('./x')`, `vi.mock(import('./x.js'))`), anywhere in the file;
 * undefined when one is not a literal.
 */
function mockedModules(source: ts.SourceFile): string[] | undefined {
  const names: string[] = [];

  for (const node of descendants(source)) {
    if (!ts.isCallExpression(node)) continue;
    const callee = skipParens(node.expression);

    if (!ts.isPropertyAccessExpression(callee) && !ts.isElementAccessExpression(callee)) continue;
    const member = memberName(callee);

    // `vi.mock`, an aliased `jest`, or a namespaced one (`import * as j from '@jest/globals'; j.jest.mock`).
    if (member === undefined || !MODULE_LOADERS.has(member)) continue;

    if (!runner.mockObjects.has(runnerExport(skipParens(callee.expression))?.name ?? '')) continue;
    let argument = node.arguments[0] ? skipParens(node.arguments[0]) : undefined;

    if (argument && ts.isCallExpression(argument) && argument.expression.kind === ts.SyntaxKind.ImportKeyword)
      argument = argument.arguments[0];

    if (!argument || !ts.isStringLiteralLike(argument)) return undefined;
    names.push(argument.text);
  }

  return names;
}

/**
 * The runner or assertion module a top-level `const` binds with a plain `require` (CommonJS test files): `const {
 * test, describe: suite } = require('node:test')`, `const test = require('node:test')`, `const assert =
 * require('node:assert').strict`. Such a declaration binds names as an import does and runs nothing else; undefined
 * for anything else (a `let`, a nested declaration, a default or rest element in the pattern, another module).
 */
function staticRunnerRequire(node: ts.Node): string | undefined {
  if (
    !ts.isVariableDeclaration(node) ||
    !node.initializer ||
    (ts.getCombinedNodeFlags(node) & ts.NodeFlags.Const) === 0 ||
    !ts.isVariableStatement(node.parent.parent) ||
    !ts.isSourceFile(node.parent.parent.parent)
  )
    return undefined;
  const loaded = requiredModule(node.initializer);

  if (loaded === undefined || !(runner.modules.has(loaded) || runner.assertModules.has(loaded)))
    return undefined;

  if (ts.isIdentifier(node.name)) return loaded;

  return ts.isObjectBindingPattern(node.name) &&
    node.name.elements.every(
      (element) =>
        !element.dotDotDotToken &&
        !element.initializer &&
        ts.isIdentifier(element.name) &&
        (!element.propertyName || ts.isIdentifier(element.propertyName)),
    )
    ? loaded
    : undefined;
}

/** Whether a call is the `require(...)` of a declaration `staticRunnerRequire` accepts (also under `.strict`). */
function staticRunnerRequireCall(call: ts.CallExpression): boolean {
  let current: ts.Node = call;

  while (
    ts.isPropertyAccessExpression(current.parent) ||
    ts.isParenthesizedExpression(current.parent) ||
    (ts.isElementAccessExpression(current.parent) && current.parent.expression === current)
  )
    current = current.parent;

  return staticRunnerRequire(current.parent) !== undefined;
}

/** Whether a file calls `it`, `test` or `describe` (or one of their variants) anywhere. */
function registersTests(source: ts.SourceFile): boolean {
  return descendants(source).some(
    (node) =>
      ts.isCallExpression(node) &&
      (testRegistration(node) !== undefined || describeRegistration(node) !== undefined),
  );
}

/**
 * Whether everything a test file runs while the runner collects its tests is known not to register tests static
 * analysis did not see. That is its top level and the bodies of its `describe` callbacks (recursively); test and
 * hook bodies run later and do not count. Only these are allowed there:
 * - import declarations that bind names (not a side-effect `import './x.js'`), and re-exports;
 * - type, interface and ambient declarations, and function declarations (their bodies run only when called);
 * - class declarations with no decorators, static blocks or static initializers that call anything;
 * - `const`/`let`/`var` declarations whose values call nothing (see `inertExpression`);
 * - calls of the runner's API (`it`, `test`, `describe` and their variants, hooks, `vi.mock`, `expect.extend`) whose
 *   arguments call nothing other than that API, with a `describe` callback checked in turn.
 * Anything else (a call such as `runTests()`, `new`, `await`, a dynamic import, `if`, `for`, `try`) makes the file
 * open.
 */
function closedCollection(source: ts.SourceFile, local?: LocalCalls, looseRequires = false): boolean {
  const runnerOwn = (name: string) =>
    runner.tests.has(name) ||
    runner.suites.has(name) ||
    runner.hooks.has(name) ||
    runner.expect.has(name) ||
    runner.typeLevel.has(name) ||
    runner.assertObjects.has(name) ||
    runner.mockObjects.has(name);
  /**
   * Names that are data wherever the file uses them: every declaration of the name is a `const` whose value is a
   * literal, or an array or object of literals (no function, no call).
   */
  const dataConstants = (() => {
    const data = (node: ts.Expression): boolean => {
      const expression = skipParens(node);

      if (
        ts.isStringLiteralLike(expression) ||
        ts.isNumericLiteral(expression) ||
        ts.isBigIntLiteral(expression) ||
        expression.kind === ts.SyntaxKind.TrueKeyword ||
        expression.kind === ts.SyntaxKind.FalseKeyword ||
        expression.kind === ts.SyntaxKind.NullKeyword
      )
        return true;

      if (ts.isPrefixUnaryExpression(expression)) return data(expression.operand);

      if (ts.isArrayLiteralExpression(expression)) return expression.elements.every(data);

      return (
        ts.isObjectLiteralExpression(expression) &&
        expression.properties.every(
          (property) =>
            ts.isPropertyAssignment(property) &&
            !ts.isComputedPropertyName(property.name) &&
            data(property.initializer),
        )
      );
    };
    const verdict = new Map<string, boolean>();
    const mark = (name: string, isData: boolean) => verdict.set(name, (verdict.get(name) ?? true) && isData);

    for (const node of descendants(source)) {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name))
        mark(
          node.name.text,
          (ts.getCombinedNodeFlags(node) & ts.NodeFlags.Const) !== 0 &&
            node.initializer !== undefined &&
            data(node.initializer),
        );
      else if (ts.isParameter(node) || ts.isBindingElement(node) || ts.isVariableDeclaration(node)) {
        // A destructured or parameter name may hold anything.
        for (const element of [node.name, ...descendants(node.name)])
          if (ts.isIdentifier(element)) mark(element.text, false);
      } else if (
        (ts.isFunctionDeclaration(node) ||
          ts.isClassDeclaration(node) ||
          ts.isFunctionExpression(node) ||
          ts.isClassExpression(node) ||
          ts.isImportSpecifier(node) ||
          ts.isImportClause(node) ||
          ts.isNamespaceImport(node)) &&
        node.name
      )
        mark(node.name.text, false);
    }

    return new Set([...verdict].filter(([, isData]) => isData).map(([name]) => name));
  })();
  /**
   * Inside a mock factory: the factory's own parameters, which it may call (`importOriginal()`), and whether `await`
   * and `return` are allowed.
   */
  let callable = new Set<string>();
  let inFactory = false;
  /** In a mock factory: constants holding what its parameters returned (`const actual = await importOriginal()`). */
  let factoryValues = new Set<string>();
  /** In a function run now other than a mock factory: what it returns may be called. */
  let immediate = false;
  /**
   * A call of the runner's API, by the identifier its callee chain starts with (`vi.mock`, `it.each(rows)`). The
   * factories of `vi.mock`, `vi.doMock`, `vi.hoisted` (and Jest's) run while the file is collected, so their code is
   * checked like a `describe` callback.
   */
  /**
   * Whether the arguments of one call in a runner call chain are safe to evaluate now. Every argument is evaluated
   * (`beforeEach(setup())`). An inline function is passed, not run, only where the runner is known to defer it:
   * test, hook and `describe` callbacks (a `describe` callback is checked as collection code elsewhere), mock
   * implementations (`vi.fn`, `mockImplementation`), fixtures and matchers (`test.extend`, `expect.extend`). A mock
   * factory or `vi.hoisted` runs now, and so may a function given to any other API (`expect(fn).toThrow()`,
   * `assert.throws(fn)`, `vi.waitFor(fn)`): its body is checked as running now. A mock factory may only be inline.
   */
  /**
   * The matchers given to `expect.extend`, which run whenever a matcher of that name is called, built-in names
   * included (`expect.extend({ toBe() { … } })`): each is checked as code that runs now. Only an object literal of
   * methods and functions can be read.
   */
  const matchersOk = (argument: ts.Expression): boolean => {
    const matchers = skipParens(argument);

    return (
      ts.isObjectLiteralExpression(matchers) &&
      matchers.properties.every((property) => {
        if (property.name && ts.isComputedPropertyName(property.name) && !inert(property.name.expression))
          return false;

        if (ts.isMethodDeclaration(property)) return closedFunction(property, 'immediate');

        if (ts.isPropertyAssignment(property)) {
          const value = skipParens(property.initializer);

          return isFunction(value) ? closedFunction(value, 'immediate') : passable(value);
        }

        return ts.isShorthandPropertyAssignment(property) && passable(property.name);
      })
    );
  };
  const argumentsOk = (call: ts.CallExpression): boolean => {
    const member = accessedMember(skipParens(call.expression));

    if (member === 'extend') {
      const callee = skipParens(call.expression);
      const owner =
        ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)
          ? runnerExport(skipParens(callee.expression))?.name
          : undefined;

      if (owner !== undefined && runner.expect.has(owner)) return call.arguments.every(matchersOk);
    }

    // `vi.spyOn(expect, 'assertions').mockImplementation(fn)` replaces the runner's own API, whose later calls are
    // read as the runner's.
    if (member === 'spyOn' && spiesOnRunner(call)) return false;

    // `vi.stubGlobal(name, value)` replaces a global: a later call of that global runs the value. The runner's own
    // API (`vi.stubGlobal('beforeEach', sharedSuite)`), or a name not written as a literal, is replaced unseen; any
    // other global runs what it is given, which is checked as an argument that may be called.
    if (member === 'stubGlobal') {
      const callee = skipParens(call.expression);
      const owner =
        ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)
          ? runnerExport(skipParens(callee.expression))?.name
          : undefined;

      if (owner !== undefined && runner.mockObjects.has(owner)) {
        const [key, ...values] = call.arguments;

        if (!key || !ts.isStringLiteralLike(key) || runnerOwn(key.text) || GLOBAL_OBJECTS.has(key.text))
          return false;

        return values.every((value) =>
          isFunction(value) ? closedFunction(value, 'immediate') : passable(value),
        );
      }
    }
    const factory = member !== undefined && MOCK_FACTORIES.has(member);
    const defers =
      !factory &&
      ((member !== undefined && DEFERRING.has(member)) ||
        testRegistration(call) !== undefined ||
        describeRegistration(call) !== undefined ||
        runner.hooks.has(runnerExport(skipParens(call.expression))?.name ?? ''));

    return call.arguments.every((argument) => {
      if (isFunction(argument)) return defers || closedFunction(argument, factory ? 'factory' : 'immediate');

      // A factory passed by reference (`vi.mock(path, factory)`) is not checked: only data may be passed.
      if (factory)
        return (
          ts.isStringLiteralLike(argument) ||
          ts.isNumericLiteral(argument) ||
          (ts.isObjectLiteralExpression(argument) && inert(argument))
        );

      // An API that may call what it is given (`expect(f).toThrow()`, `assert.throws(f)`, `vi.waitFor(f)`) must not
      // be given anything that may be a function, through any branch (`cond ? f : g`, `a && f`), unless it only
      // stores values (`it.each(rows)`, `vi.spyOn`).
      if (member !== undefined && FRESH_VALUES.has(member)) return matcherArgument(argument);

      if (!defers && !(member !== undefined && NON_CALLING.has(member))) return passable(argument);

      return inert(argument);
    });
  };
  /** Whether the file resets or restores every mock anywhere (`vi.resetAllMocks()`, `jest.restoreAllMocks()`). */
  let resetsAll: boolean | undefined;
  const resetsAllMocks = (): boolean => {
    resetsAll ??= descendants(source).some(
      (node) =>
        ts.isCallExpression(node) &&
        ['resetAllMocks', 'restoreAllMocks'].includes(accessedMember(skipParens(node.expression)) ?? ''),
    );

    return resetsAll;
  };
  /**
   * What an asymmetric matcher (`expect.any(Number)`, `expect.objectContaining({ … })`) may take: a global
   * constructor, literals, plain data and nested matchers. A function or method in it (an `asymmetricMatch`) runs
   * while values are compared, so it is checked as run now; a getter or setter, or anything else, as an argument
   * that may be called.
   */
  const matcherArgument = (node: ts.Expression): boolean => {
    const value = skipParens(node);

    if (ts.isIdentifier(value) && GLOBAL_CONSTRUCTORS.has(value.text) && runnerName(value) === value.text)
      return true;

    if (isFunction(value)) return closedFunction(value, 'immediate');

    if (ts.isArrayLiteralExpression(value))
      return value.elements.every((element) => ts.isOmittedExpression(element) || matcherArgument(element));

    if (ts.isObjectLiteralExpression(value))
      return value.properties.every((property) => {
        if (property.name && ts.isComputedPropertyName(property.name) && !inert(property.name.expression))
          return false;

        if (ts.isPropertyAssignment(property)) return matcherArgument(property.initializer);

        if (ts.isShorthandPropertyAssignment(property)) return matcherArgument(property.name);

        if (ts.isMethodDeclaration(property)) return closedFunction(property, 'immediate');

        return ts.isSpreadAssignment(property) && passable(property.expression);
      });

    if (ts.isCallExpression(value)) {
      const member = accessedMember(skipParens(value.expression));

      // A nested matcher (`expect.objectContaining({ a: expect.any(Number) })`).
      if (member !== undefined && FRESH_VALUES.has(member)) return runnerCall(value);
    }

    return passable(value);
  };
  /** A call whose result is called in turn by a registration (`it.each(rows)(name, fn)`, `test.skipIf(c)(…)`). */
  const registrationFactoryCall = (node: ts.CallExpression | ts.TaggedTemplateExpression): boolean => {
    const member = accessedMember(skipParens(ts.isCallExpression(node) ? node.expression : node.tag));

    return (
      member !== undefined && (runner.registrationFactories.has(member) || runner.tableFactories.has(member))
    );
  };
  const runnerCall = (node: ts.CallExpression | ts.TaggedTemplateExpression): boolean => {
    let callee: ts.Expression = ts.isCallExpression(node) ? node.expression : node.tag;

    if (ts.isCallExpression(node) ? !argumentsOk(node) : !inert(node.template)) return false;

    // Whether `callee` is called itself, rather than one of its members (`expect(x).toBe(1)` calls `toBe`).
    let called = true;
    // The member accessed on the root, which names the export when the root is a namespace (`vitest.it`).
    let first: string | undefined;
    // Every member accessed along the callee chain.
    const members: string[] = [];

    for (;;) {
      callee = skipParens(callee);

      if (ts.isCallExpression(callee) || ts.isTaggedTemplateExpression(callee)) {
        // Calling what a call returned runs code static analysis does not see (`vi.fn(fn)()`), unless that call
        // makes a registration function.
        if (called && !registrationFactoryCall(callee)) return false;

        if (ts.isCallExpression(callee) ? !argumentsOk(callee) : !inert(callee.template)) return false;
        callee = ts.isCallExpression(callee) ? callee.expression : callee.tag;
        called = true;
      } else if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
        // `vi['mock']` is `vi.mock`; a key computed at run time could name anything.
        first = accessedMember(callee);

        if (first === undefined) return false;
        members.push(first);
        callee = callee.expression;
        called = false;
      } else break;
    }

    if (!ts.isIdentifier(callee)) return false;
    const resolved = runnerName(callee);
    const name = resolved === NAMESPACE ? first : resolved;

    if (name === undefined || !runnerOwn(name)) return false;

    // A matcher other than the runner's own (`expect(0).toRegister()` after `expect.extend`) runs code from wherever
    // it was registered.
    // The member that names the export on a namespace (`v.expect(1).toBe(1)`) is not one of them.
    const matcherMembers = resolved === NAMESPACE ? members.slice(0, -1) : members;

    if (runner.expect.has(name) && matcherMembers.some((member) => !EXPECT_MEMBERS.has(member))) return false;

    // A call of `it`, `test` or `describe` that the inventory does not record as a registration (`it.extend(…)`, a
    // form it does not read) may register tests it does not see.
    return (
      !ts.isCallExpression(node) ||
      !(runner.tests.has(name) || runner.suites.has(name)) ||
      testRegistration(node) !== undefined ||
      describeRegistration(node) !== undefined
    );
  };
  /** The member a property or element access names, when written as a name or a literal key. */
  const accessedMember = (node: ts.Expression): string | undefined =>
    ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) ? memberName(node) : undefined;
  /**
   * Whether a call in a mock factory obtains a module namespace: a call of the factory's own parameter
   * (`importOriginal()`), or the runner's module loader (`vi.importActual(path)`), whose module is followed apart.
   */
  const obtainsModule = (call: ts.CallExpression): boolean => {
    const callee = skipParens(call.expression);

    if (ts.isIdentifier(callee)) return callable.has(callee.text);

    return (
      (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) &&
      MODULE_LOADERS.has(memberName(callee) ?? '') &&
      runner.mockObjects.has(runnerExport(skipParens(callee.expression))?.name ?? '')
    );
  };
  /** How many times a function body declares a name, in any scope it contains. */
  const declarationsOf = (body: ts.Node, name: string): number =>
    descendants(body).filter(
      (node) =>
        (ts.isVariableDeclaration(node) ||
          ts.isParameter(node) ||
          ts.isBindingElement(node) ||
          ts.isFunctionDeclaration(node) ||
          ts.isClassDeclaration(node)) &&
        node.name !== undefined &&
        ts.isIdentifier(node.name) &&
        node.name.text === name,
    ).length;
  /** Names a function body declares or assigns anywhere, which may then stand for something other than a parameter. */
  const rebound = (body: ts.Node): Set<string> => {
    const names = new Set<string>();
    const bind = (name: ts.BindingName | undefined) => {
      if (!name) return;

      if (ts.isIdentifier(name)) names.add(name.text);
      else for (const element of name.elements) if (!ts.isOmittedExpression(element)) bind(element.name);
    };

    for (const node of descendants(body)) {
      if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node))
        bind(node.name);
      else if (
        (ts.isFunctionDeclaration(node) ||
          ts.isClassDeclaration(node) ||
          ts.isClassExpression(node) ||
          ts.isFunctionExpression(node)) &&
        node.name
      )
        names.add(node.name.text);
      else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
        ts.isIdentifier(skipParens(node.left))
      )
        names.add((skipParens(node.left) as ts.Identifier).text);
      else if (
        (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        ts.isIdentifier(node.operand)
      )
        names.add(node.operand.text);
    }

    return names;
  };
  /**
   * An expression that calls nothing when evaluated, other than the runner's API: literals, names, member access,
   * arrays and objects of such, operators over them, and function and class expressions (not run when created).
   */
  const inert = (node: ts.Node): boolean => {
    if (
      ts.isLiteralExpression(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isIdentifier(node) ||
      ts.isPrivateIdentifier(node) ||
      node.kind === ts.SyntaxKind.TrueKeyword ||
      node.kind === ts.SyntaxKind.FalseKeyword ||
      node.kind === ts.SyntaxKind.NullKeyword ||
      node.kind === ts.SyntaxKind.ThisKeyword ||
      ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node)
    )
      return true;

    if (ts.isClassExpression(node)) return inertClass(node);

    // `require('./data.json')`, `import('./data.json', { with: { type: 'json' } })`: data, no code.
    if (ts.isCallExpression(node) && loadsLocalJson(node)) return true;

    if (ts.isAwaitExpression(node)) return inFactory && inert(node.expression);

    if (ts.isCallExpression(node)) {
      const callee = skipParens(node.expression);

      if (ts.isIdentifier(callee) && callable.has(callee.text)) return node.arguments.every(inert);
    }

    // A `describe` anywhere (`const suite = describe('shared', sharedSuite)`) runs its callback now.
    if (ts.isCallExpression(node) && describeRegistration(node)) return closedExpression(node);

    if (ts.isCallExpression(node) && localCall(node)) return true;

    if (ts.isCallExpression(node) || ts.isTaggedTemplateExpression(node)) return runnerCall(node);

    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isNonNullExpression(node) ||
      ts.isTypeAssertionExpression(node) ||
      ts.isTypeOfExpression(node)
    )
      return inert(node.expression);

    // Spreading reads every property or runs the iterator of what is spread.
    if (ts.isSpreadElement(node) || ts.isSpreadAssignment(node))
      return readable(node.expression) && inert(node.expression);

    if (ts.isPrefixUnaryExpression(node)) return inert(node.operand);

    if (ts.isPropertyAccessExpression(node)) return readable(node) && inert(node.expression);

    if (ts.isElementAccessExpression(node))
      return readable(node) && inert(node.expression) && inert(node.argumentExpression);

    if (ts.isTemplateExpression(node)) return node.templateSpans.every((span) => inert(span.expression));

    if (ts.isArrayLiteralExpression(node))
      return node.elements.every((element) => ts.isOmittedExpression(element) || inert(element));

    if (ts.isObjectLiteralExpression(node))
      return node.properties.every((property) => {
        // Spreading reads every property of what is spread.
        if (ts.isSpreadAssignment(property))
          return readable(property.expression) && inert(property.expression);

        if (property.name && ts.isComputedPropertyName(property.name) && !inert(property.name.expression))
          return false;

        // A getter or setter runs when the property is read or written, which collection code may do.
        if (ts.isGetAccessorDeclaration(property) || ts.isSetAccessorDeclaration(property)) return false;

        // Methods are not run when the object is made.
        return !ts.isPropertyAssignment(property) || inert(property.initializer);
      });

    if (ts.isConditionalExpression(node))
      return inert(node.condition) && inert(node.whenTrue) && inert(node.whenFalse);

    if (ts.isBinaryExpression(node))
      return (
        !(
          node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
        ) &&
        node.operatorToken.kind !== ts.SyntaxKind.CommaToken &&
        inert(node.left) &&
        inert(node.right)
      );

    return false;
  };
  /**
   * Whether reading properties of an expression (`options.rows`, `...cases`) runs no code: what is read starts from a
   * constant of plain data (in this file, or imported from a local module), the runner's API, or, in a mock factory,
   * what the factory obtained. A getter, a proxy or an iterator elsewhere could run anything.
   */
  const readable = (node: ts.Expression): boolean => {
    let root = skipParens(node);

    while (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root))
      root = skipParens(root.expression);

    if (inFactory) {
      // In a mock factory, what it obtained from its own parameters (`await importOriginal()`), directly or held in a
      // constant: the original module.
      let obtained = root;

      if (ts.isAwaitExpression(obtained)) obtained = skipParens(obtained.expression);

      if (ts.isCallExpression(obtained) && obtainsModule(obtained)) return true;

      if (ts.isIdentifier(root) && factoryValues.has(root.text)) return true;
    }

    if (!ts.isIdentifier(root))
      return ts.isArrayLiteralExpression(root) || ts.isObjectLiteralExpression(root);

    if (dataConstants.has(root.text) || (local?.dataValue(root) ?? false)) return true;
    const name = runnerName(root);

    return name === NAMESPACE || runnerOwn(name);
  };
  const inertClass = (node: ts.ClassLikeDeclaration): boolean =>
    !ts.getDecorators(node)?.length &&
    (node.heritageClauses ?? []).every((clause) => clause.types.every((type) => inert(type.expression))) &&
    node.members.every(
      (member) =>
        !ts.isClassStaticBlockDeclaration(member) &&
        // A static getter or setter runs when collection code reads or writes it.
        !(
          (ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)) &&
          (ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Static) !== 0
        ) &&
        !(ts.canHaveDecorators(member) && ts.getDecorators(member)?.length) &&
        // An instance field's initializer runs when the class is constructed, as its methods run when called: only a
        // static one runs now.
        (!ts.isPropertyDeclaration(member) ||
          !member.initializer ||
          (ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Static) === 0 ||
          inert(member.initializer)) &&
        (!member.name || !ts.isComputedPropertyName(member.name) || inert(member.name.expression)),
    );
  const closed = (node: ts.Node): boolean => {
    if (ts.isImportDeclaration(node)) return node.importClause !== undefined;

    if (ts.isImportEqualsDeclaration(node)) return ts.isEntityName(node.moduleReference);

    if (
      ts.isExportDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isEmptyStatement(node)
    )
      return true;

    if (ts.isEnumDeclaration(node))
      return node.members.every((member) => !member.initializer || inert(member.initializer));

    if (ts.isModuleDeclaration(node))
      return (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Ambient) !== 0;

    // What a function run now returns may be called in turn (`factory()()`); a mock factory returns the module.
    if (ts.isReturnStatement(node))
      return inFactory && (!node.expression || (immediate ? passable : inert)(node.expression));

    if (ts.isClassDeclaration(node)) return inertClass(node);

    if (ts.isExportAssignment(node)) return inert(node.expression);

    if (ts.isVariableStatement(node))
      return node.declarationList.declarations.every(
        // Defaults in a destructuring pattern (`const { a = setup() } = {}`) run too.
        (declaration) =>
          staticRunnerRequire(declaration) !== undefined ||
          (looseRequires && ts.isSourceFile(node.parent) && boundPackageRequire(declaration)) ||
          ((!declaration.initializer || inert(declaration.initializer)) &&
            inertBinding(declaration.name) &&
            destructurable(declaration)),
      );

    // CommonJS exports of a value that runs nothing (`module.exports = { … }`, `exports.drop = function () {}`).
    if (
      ts.isExpressionStatement(node) &&
      ts.isSourceFile(node.parent) &&
      ts.isBinaryExpression(skipParens(node.expression)) &&
      (skipParens(node.expression) as ts.BinaryExpression).operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      commonJsExportsTarget((skipParens(node.expression) as ts.BinaryExpression).left) &&
      inert((skipParens(node.expression) as ts.BinaryExpression).right)
    )
      return true;

    return (
      ts.isExpressionStatement(node) &&
      (closedExpression(node.expression) || (inFactory && inert(node.expression)))
    );
  };
  /**
   * Destructuring reads properties (an object pattern) or runs an iterator (an array pattern): only from a value that
   * runs no code when read, and for an array pattern, a literal array or a constant of plain data.
   */
  const destructurable = (declaration: ts.VariableDeclaration): boolean =>
    patternSource(declaration.name, declaration.initializer);
  /** Whether a value is a constant of plain data or read from one, so that everything inside it is plain too. */
  const plainRoot = (node: ts.Expression): boolean => {
    let root = skipParens(node);

    while (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root))
      root = skipParens(root.expression);

    return ts.isIdentifier(root) && (dataConstants.has(root.text) || (local?.dataValue(root) ?? false));
  };
  /**
   * Whether destructuring `source` with `pattern` runs no code, nested patterns included: an object pattern reads
   * from a value that runs no code when read, an array pattern iterates a literal array or plain data, and each
   * nested pattern's own part of the source is checked in turn (or must be plain data when it cannot be told).
   */
  const patternSource = (pattern: ts.BindingName, value: ts.Expression | undefined): boolean => {
    if (ts.isIdentifier(pattern)) return true;

    if (value === undefined) return false;
    let source = skipParens(value);

    while (ts.isAsExpression(source) || ts.isSatisfiesExpression(source) || ts.isNonNullExpression(source))
      source = skipParens(source.expression);

    if (plainRoot(source)) return true;

    if (ts.isObjectBindingPattern(pattern)) {
      if (!readable(source)) return false;

      return pattern.elements.every((element) => {
        if (ts.isIdentifier(element.name)) return true;
        const key = element.propertyName ?? element.name;
        const name = ts.isIdentifier(key) || ts.isStringLiteral(key) ? key.text : undefined;
        let part: ts.Expression | undefined;

        if (name !== undefined && ts.isObjectLiteralExpression(source)) {
          for (const property of source.properties) {
            // A spread or computed key may supply the property: the part cannot be told.
            if (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property))
              part = undefined;
            else if (
              property.name &&
              !ts.isComputedPropertyName(property.name) &&
              property.name.text === name
            )
              part = ts.isPropertyAssignment(property) ? property.initializer : property.name;
          }
        }

        return patternSource(element.name, part ?? element.initializer);
      });
    }

    if (!ts.isArrayLiteralExpression(source)) return false;

    return pattern.elements.every((element, index) => {
      if (ts.isOmittedExpression(element) || ts.isIdentifier(element.name)) return true;
      const before = source.elements.slice(0, index + 1);

      // After a spread the item at this position cannot be told.
      if (element.dotDotDotToken || before.some((item) => ts.isSpreadElement(item))) return false;
      const part = source.elements[index];

      return patternSource(element.name, part && !ts.isOmittedExpression(part) ? part : element.initializer);
    });
  };
  /** Default values in a parameter or binding pattern, which run when the function is called. */
  const inertBinding = (name: ts.BindingName): boolean =>
    ts.isIdentifier(name) ||
    name.elements.every(
      (element) =>
        ts.isOmittedExpression(element) ||
        ((!element.initializer || inert(element.initializer)) &&
          (!element.propertyName ||
            !ts.isComputedPropertyName(element.propertyName) ||
            inert(element.propertyName.expression)) &&
          inertBinding(element.name)),
    );
  /**
   * A function the runner calls while collecting: a `describe` callback, or a mock factory (`factory`), which may
   * call its own parameters (`importOriginal()`), await, and return.
   */
  const closedFunction = (
    fn: ts.ArrowFunction | ts.FunctionExpression | ts.MethodDeclaration,
    mode: 'describe' | 'factory' | 'immediate',
  ): boolean => {
    const body = fn.body;

    if (body === undefined) return false;
    // Default values are used when the caller passes nothing, and the function may call them
    // (`expect((run = sharedSuite) => run()).not.toThrow()`).
    if (
      !fn.parameters.every(
        (parameter) =>
          (!parameter.initializer || passable(parameter.initializer)) && inertBinding(parameter.name),
      )
    )
      return false;
    const saved = { callable, inFactory, factoryValues, immediate };
    immediate = mode === 'immediate';
    const factory = mode === 'factory';

    if (mode !== 'describe') {
      // A parameter the body declares again or assigns may no longer be the factory's own.
      // Only a mock factory's parameters are the runner's (`importOriginal`); a function run by another API, or by
      // a local function, gets them from code not checked here.
      const shadowed = rebound(body);
      callable = new Set(
        factory
          ? fn.parameters.flatMap((parameter) =>
              ts.isIdentifier(parameter.name) && !shadowed.has(parameter.name.text)
                ? [parameter.name.text]
                : [],
            )
          : [],
      );
      inFactory = true;
      factoryValues = new Set();

      if (ts.isBlock(body))
        for (const statement of body.statements)
          if (
            ts.isVariableStatement(statement) &&
            (statement.declarationList.flags & ts.NodeFlags.Const) !== 0
          )
            for (const declaration of statement.declarationList.declarations) {
              let value = declaration.initializer ? skipParens(declaration.initializer) : undefined;

              if (value && ts.isAwaitExpression(value)) value = skipParens(value.expression);

              if (
                ts.isIdentifier(declaration.name) &&
                // A `const` cannot be assigned again; a second declaration of the name (in a nested scope) could
                // stand for something else.
                declarationsOf(body, declaration.name.text) === 1 &&
                value &&
                ts.isCallExpression(value) &&
                obtainsModule(value)
              )
                factoryValues.add(declaration.name.text);
            }
    } else {
      callable = new Set();
      inFactory = false;
      factoryValues = new Set();
    }

    try {
      return ts.isBlock(body)
        ? body.statements.every(closed)
        : mode === 'immediate'
          ? passable(body)
          : mode === 'factory'
            ? inert(body)
            : closedExpression(body);
    } finally {
      ({ callable, inFactory, factoryValues, immediate } = saved);
    }
  };
  /**
   * A call of a local function that cannot reach code static analysis does not see (`localCallee`), with arguments
   * checked as for an API that may call them.
   */
  const localCall = (call: ts.CallExpression): boolean =>
    (local?.callee(call) ?? false) && argumentsOk(call) && call.arguments.every(passable);
  /**
   * An argument of a local call, which the function may call anything in: inline functions are checked as run,
   * names only when they are data or local functions that reach nothing unseen, and objects and arrays item by item;
   * a member access, a method or an accessor may be a function from anywhere.
   */
  const passable = (node: ts.Expression): boolean => {
    const expression = skipParens(node);

    if (isFunction(expression)) return closedFunction(expression, 'immediate');

    if (ts.isIdentifier(expression))
      return dataConstants.has(expression.text) || (local?.functionValue(expression) ?? false);

    if (ts.isSpreadElement(expression)) return passable(expression.expression);

    // Every value the expression may produce.
    if (
      ts.isAsExpression(expression) ||
      ts.isSatisfiesExpression(expression) ||
      ts.isNonNullExpression(expression) ||
      ts.isTypeAssertionExpression(expression)
    )
      return passable(expression.expression);

    if (ts.isConditionalExpression(expression))
      return inert(expression.condition) && passable(expression.whenTrue) && passable(expression.whenFalse);

    if (ts.isBinaryExpression(expression)) {
      const operator = expression.operatorToken.kind;

      if (
        operator === ts.SyntaxKind.AmpersandAmpersandToken ||
        operator === ts.SyntaxKind.BarBarToken ||
        operator === ts.SyntaxKind.QuestionQuestionToken
      )
        return passable(expression.left) && passable(expression.right);

      if (operator === ts.SyntaxKind.CommaToken) return inert(expression.left) && passable(expression.right);
    }

    if (ts.isArrayLiteralExpression(expression))
      return expression.elements.every((element) => ts.isOmittedExpression(element) || passable(element));

    if (ts.isObjectLiteralExpression(expression))
      return expression.properties.every((property) => {
        if (property.name && ts.isComputedPropertyName(property.name) && !inert(property.name.expression))
          return false;

        if (ts.isPropertyAssignment(property)) return passable(property.initializer);

        if (ts.isShorthandPropertyAssignment(property)) return passable(property.name);

        if (ts.isSpreadAssignment(property)) return passable(property.expression);

        return false;
      });

    if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) return false;

    // A mock made here (`vi.fn(impl)`, `vi.spyOn(o, 'm').mockImplementation(impl)`) runs its implementation when
    // what it is given to calls it.
    if (ts.isCallExpression(expression)) {
      // A spy that replaces nothing (`vi.spyOn(o, 'm')`) calls the original method when called, and so does one whose
      // replacement is undone later in the chain (`.mockReset()`, `.mockRestore()`) or by a reset of every mock in the
      // file (`vi.restoreAllMocks()`).
      let replaced = false;
      let undone = resetsAllMocks();

      for (let call: ts.Expression = expression; ; ) {
        call = skipParens(call);

        if (ts.isCallExpression(call)) {
          const member = accessedMember(skipParens(call.expression)) ?? '';

          if (DEFERRING.has(member) && !call.arguments.every(passable)) return false;

          // The chain is read from its last call: an undoing call there comes after any replacement before it.
          if (member === 'mockReset' || member === 'mockRestore') undone = true;

          // A one-shot override (`mockImplementationOnce`) leaves the original for later calls.
          if (PERMANENT_REPLACEMENTS.has(member) && !undone) replaced = true;

          if (member === 'spyOn' && !replaced) {
            const spied = call.arguments[0];

            if (!spied || !plainRoot(spied)) return false;
          }

          // Any other call may hand back what it is given (`vi.mocked(fn)` returns `fn`), unless it makes a fresh
          // matcher (`expect.any(Number)`).
          if (
            !DEFERRING.has(member) &&
            member !== 'spyOn' &&
            !FRESH_VALUES.has(member) &&
            !call.arguments.every(passable)
          )
            return false;
          call = call.expression;
        } else if (ts.isPropertyAccessExpression(call) || ts.isElementAccessExpression(call))
          call = call.expression;
        else break;
      }
    }

    return inert(expression);
  };
  /** An expression run as a statement at collection level: a directive, or a call of the runner's API. */
  const closedExpression = (node: ts.Expression): boolean => {
    const expression = skipParens(node);

    // A directive such as 'use strict'.
    if (ts.isStringLiteral(expression)) return true;

    if (!ts.isCallExpression(expression)) return false;

    if (localCall(expression)) return true;

    if (!runnerCall(expression)) return false;

    if (!describeRegistration(expression)) return true;
    const callback = callbackArgument(expression);

    // `describe('suite', sharedSuite)` runs a function whose body is not checked here.
    if (callback === undefined || !isFunction(callback))
      return callback === undefined || callback === expression.arguments[0];

    return closedFunction(callback, 'describe');
  };

  const previousStrict = strictRunnerNames;
  strictRunnerNames = true;

  try {
    return source.statements.every(closed);
  } finally {
    strictRunnerNames = previousStrict;
  }
}

/**
 * Members of `expect` and of what it returns that are the runner's own (Vitest's and Jest's built-in matchers,
 * modifiers and asymmetric matchers); any other member is a custom matcher registered with `expect.extend`.
 */
const EXPECT_MEMBERS = new Set([
  'not',
  'resolves',
  'rejects',
  'soft',
  'poll',
  'extend',
  'assertions',
  'hasAssertions',
  'any',
  'anything',
  'objectContaining',
  'arrayContaining',
  'stringContaining',
  'stringMatching',
  'closeTo',
  'addSnapshotSerializer',
  'addEqualityTesters',
  'unreachable',
  'getState',
  'setState',
  'toBe',
  'toEqual',
  'toStrictEqual',
  'toBeTruthy',
  'toBeFalsy',
  'toBeNull',
  'toBeUndefined',
  'toBeDefined',
  'toBeNaN',
  'toContain',
  'toContainEqual',
  'toHaveLength',
  'toHaveProperty',
  'toMatch',
  'toMatchObject',
  'toThrow',
  'toThrowError',
  'toBeInstanceOf',
  'toBeGreaterThan',
  'toBeGreaterThanOrEqual',
  'toBeLessThan',
  'toBeLessThanOrEqual',
  'toBeCloseTo',
  'toBeTypeOf',
  'toBeOneOf',
  'toSatisfy',
  'toMatchSnapshot',
  'toMatchInlineSnapshot',
  'toMatchFileSnapshot',
  'toThrowErrorMatchingSnapshot',
  'toThrowErrorMatchingInlineSnapshot',
  'toHaveBeenCalled',
  'toHaveBeenCalledTimes',
  'toHaveBeenCalledWith',
  'toHaveBeenLastCalledWith',
  'toHaveBeenNthCalledWith',
  'toHaveBeenCalledOnce',
  'toHaveBeenCalledExactlyOnceWith',
  'toHaveBeenCalledBefore',
  'toHaveBeenCalledAfter',
  'toHaveReturned',
  'toHaveReturnedTimes',
  'toHaveReturnedWith',
  'toHaveLastReturnedWith',
  'toHaveNthReturnedWith',
  'toHaveResolved',
  'toHaveResolvedTimes',
  'toHaveResolvedWith',
  'toHaveLastResolvedWith',
  'toHaveNthResolvedWith',
  'toBeCalled',
  'toBeCalledTimes',
  'toBeCalledWith',
  'lastCalledWith',
  'nthCalledWith',
  'toReturn',
  'toReturnTimes',
  'toReturnWith',
  'lastReturnedWith',
  'nthReturnedWith',
  'toBeCalledOnce',
]);

/** Members of the runner's mock object whose function arguments run while a test file is collected. */
const MOCK_FACTORIES = new Set(['mock', 'doMock', 'hoisted', 'unstable_mockModule', 'setMock']);

/**
 * Members of the runner's API that store or inspect their arguments without calling them: table and condition
 * factories of registrations, spies and stubs, timers and module registry controls.
 */
const NON_CALLING = new Set([
  'each',
  'for',
  'skipIf',
  'runIf',
  'spyOn',
  'stubGlobal',
  'stubEnv',
  'mocked',
  'setSystemTime',
  'useFakeTimers',
  'useRealTimers',
  'setConfig',
  'resetModules',
  'clearAllMocks',
  'resetAllMocks',
  'restoreAllMocks',
  'unstubAllGlobals',
  'unstubAllEnvs',
]);

/** Global functions that convert their argument to a primitive without calling it. */
const COERCIONS = new Set([
  'BigInt',
  'Number',
  'String',
  'Boolean',
  'parseInt',
  'parseFloat',
  'isNaN',
  'isFinite',
]);

/** Members that run a function value, or reach code that runs source text. */
const UNSAFE_METHODS = new Set(['call', 'apply', 'bind', 'constructor', '__proto__', 'eval', 'Function']);

/** Global constructors an asymmetric matcher may take (`expect.any(Number)`). */
const GLOBAL_CONSTRUCTORS = new Set([
  'Number',
  'String',
  'Boolean',
  'Object',
  'Array',
  'Function',
  'Date',
  'RegExp',
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'Error',
  'TypeError',
  'RangeError',
  'Symbol',
  'BigInt',
  'Promise',
  'ArrayBuffer',
  'Uint8Array',
  'URL',
]);

/** Members of the runner's API that return a new asymmetric matcher rather than anything they are given. */
const FRESH_VALUES = new Set([
  'any',
  'anything',
  'objectContaining',
  'arrayContaining',
  'stringContaining',
  'stringMatching',
  'closeTo',
]);

/** Members of the runner's mock API that replace a spied method for every later call. */
const PERMANENT_REPLACEMENTS = new Set([
  'mockImplementation',
  'mockReturnValue',
  'mockResolvedValue',
  'mockRejectedValue',
]);

/** Members of the runner's API that keep a function argument to run later (a mock implementation, a fixture). */
const DEFERRING = new Set([
  'fn',
  'mockImplementation',
  'mockImplementationOnce',
  'mockReturnValue',
  'mockReturnValueOnce',
  'mockResolvedValue',
  'mockResolvedValueOnce',
  'mockRejectedValue',
  'mockRejectedValueOnce',
  'extend',
]);

type Registration = { name?: string; callback?: ts.Expression; modifiers: TestCaseType['modifiers'] };

/**
 * Whether a test registration surely does not run: it, or a suite registered around it, is `skip` (`it.skip`, `xit`,
 * `describe.skip`), or `todo` with a runner whose todo runs nothing (`it.todo` in Vitest or Jest; Node runs a todo),
 * not on a condition (see `conditionalRegistration`).
 */
function surelyNotRun(test: ts.CallExpression): boolean {
  for (let current: ts.Node = test; !ts.isSourceFile(current); current = current.parent) {
    if (!ts.isCallExpression(current)) continue;
    const found = current === test ? testRegistration(current) : describeRegistration(current);

    if (
      found !== undefined &&
      !conditionalRegistration(current) &&
      found.modifiers.some((modifier) => modifier === 'skip' || (modifier === 'todo' && !runner.todoRuns))
    )
      return true;
  }

  return false;
}

/** Whether a registration runs only on a condition the runner checks: `test.skipIf(cond)(...)`, `describe.runIf(cond)(...)`. */
function conditionalRegistration(node: ts.CallExpression): boolean {
  const factory = registrationFactory(node);

  return (
    (factory !== undefined && propertyChain(factory).some((name) => name === 'skipIf' || name === 'runIf')) ||
    registrationOptions(node).unknown ||
    !surelyHasRows(node)
  );
}

/**
 * Whether a registration registers at least one test: always, unless it is table-driven (`it.each(table)`,
 * `describe.for(table)`) with a table that is not a literal array with an item that is not spread, or a tagged
 * template table with a row.
 */
function surelyHasRows(node: ts.CallExpression): boolean {
  const factory = registrationFactory(node);

  if (factory === undefined || !propertyChain(factory).some((name) => runner.tableFactories.has(name)))
    return true;
  const maker = skipParens(node.expression);

  if (ts.isTaggedTemplateExpression(maker))
    return ts.isTemplateExpression(maker.template) && maker.template.templateSpans.length > 0;
  const table = ts.isCallExpression(maker) ? maker.arguments[0] : undefined;

  return (
    table !== undefined &&
    ts.isArrayLiteralExpression(skipParens(table)) &&
    (skipParens(table) as ts.ArrayLiteralExpression).elements.some(
      (element) => !ts.isSpreadElement(element) && !ts.isOmittedExpression(element),
    )
  );
}

/** Whether a table-driven registration's table is empty as written (`it.each([])`, a tagged template with no row). */
function emptyTableRegistration(node: ts.CallExpression): boolean {
  const factory = registrationFactory(node);

  if (factory === undefined || !propertyChain(factory).some((name) => runner.tableFactories.has(name)))
    return false;
  const maker = skipParens(node.expression);

  if (ts.isTaggedTemplateExpression(maker))
    return ts.isNoSubstitutionTemplateLiteral(maker.template) || maker.template.templateSpans.length === 0;
  const table = ts.isCallExpression(maker) && maker.arguments[0] ? skipParens(maker.arguments[0]) : undefined;

  // A hole (`[,]`) is no row.
  return (
    table !== undefined && ts.isArrayLiteralExpression(table) && table.elements.every(ts.isOmittedExpression)
  );
}

/** A number written as a literal (`1000`, `-1`), as a timeout is. */
function numericLiteral(node: ts.Expression): boolean {
  return (
    ts.isNumericLiteral(node) ||
    (ts.isPrefixUnaryExpression(node) &&
      (node.operator === ts.SyntaxKind.MinusToken || node.operator === ts.SyntaxKind.PlusToken) &&
      ts.isNumericLiteral(node.operand))
  );
}

/** Test options that set a modifier (Vitest's `it('x', { only: true }, fn)`, Node's `test('x', { skip: true }, fn)`). */
const OPTION_MODIFIERS = new Map<string, TestCaseType['modifiers'][number]>([
  ['only', 'only'],
  ['skip', 'skip'],
  ['todo', 'todo'],
  ['fails', 'expected_failure'],
  ['concurrent', 'concurrent'],
]);

/**
 * The modifiers an options object of a registration sets (`{ only: true }`), and whether its arguments may set ones
 * static analysis cannot read (an options value that is not a literal object, or a modifier that is not `true` or
 * `false`): such a test may or may not run.
 */
function registrationOptions(node: ts.CallExpression): {
  modifiers: TestCaseType['modifiers'];
  /** Modifiers set to `false`, which override the same modifier chained on the registration (`it.only(…, { only: false })`). */
  cleared: TestCaseType['modifiers'];
  unknown: boolean;
} {
  const modifiers: TestCaseType['modifiers'] = [];
  const cleared: TestCaseType['modifiers'] = [];
  let unknown = false;

  // Only a runner that reads an options object (Vitest); Jest's extra argument is a timeout.
  if (!runner.testOptions) return { modifiers, cleared, unknown };
  // Each modifier's value as the object ends up with it: later keys override earlier ones.
  const set = new Map<TestCaseType['modifiers'][number], boolean>();

  // Node's `test({ skip: true }, fn)` has no title: its options come first.
  const after = optionsFirst(node) ? [...node.arguments] : node.arguments.slice(1);
  // The last argument that is not a timeout (`it('x', check, 1000)`): where the callback goes.
  let last = after.length - 1;

  while (last >= 0 && numericLiteral(skipParens(after[last] as ts.Expression))) last--;

  for (const [index, argument] of after.entries()) {
    const value = skipParens(argument);

    // The callback, and a timeout.
    if (isFunction(value) || numericLiteral(value)) continue;

    // A name in the last place is the callback (`it('x', check)`, `it('x', { only: true }, check)`), unless an inline
    // callback comes before it: then it is options (`it('x', () => {}, opts)`). A name before the last place is in
    // the options place.
    if (
      ts.isIdentifier(value) &&
      index === last &&
      !after.slice(0, index).some((earlier) => isFunction(skipParens(earlier)))
    )
      continue;

    if (!ts.isObjectLiteralExpression(value)) {
      unknown = true;
      continue;
    }

    for (const property of value.properties) {
      const name =
        property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
          ? property.name.text
          : undefined;

      // A spread or a computed key may set or override any modifier.
      if (!ts.isPropertyAssignment(property) || name === undefined) {
        unknown = true;
        set.clear();
        continue;
      }
      const modifier = OPTION_MODIFIERS.get(name);

      // Only options the runner has (Node's test runner has no `fails` or `concurrent`).
      if (
        modifier === undefined ||
        (modifier === 'expected_failure'
          ? !runner.expectedFailure.has(name)
          : !runner.modifiers.has(modifier))
      )
        continue;

      const value = skipParens(property.initializer);

      if (property.initializer.kind === ts.SyntaxKind.TrueKeyword) set.set(modifier, true);
      else if (property.initializer.kind === ts.SyntaxKind.FalseKeyword) set.set(modifier, false);
      // Node: `undefined` leaves the option off, any other literal sets it (`''`, `0`, `null`).
      else if (
        runner.optionsSetUnlessFalse &&
        (ts.isIdentifier(value) ? value.text === 'undefined' : ts.isVoidExpression(value))
      )
        set.set(modifier, false);
      else if (
        runner.optionsSetUnlessFalse &&
        (ts.isStringLiteralLike(value) ||
          ts.isNumericLiteral(value) ||
          value.kind === ts.SyntaxKind.NullKeyword ||
          (ts.isPrefixUnaryExpression(value) && ts.isNumericLiteral(value.operand)))
      )
        set.set(modifier, true);
      // A reason given as a string sets it (Node's `{ skip: 'flaky on CI' }`); an empty one does not.
      else if (ts.isStringLiteralLike(property.initializer))
        set.set(modifier, property.initializer.text !== '');
      else {
        unknown = true;
        set.delete(modifier);
      }
    }
  }

  for (const [modifier, on] of set) (on ? modifiers : cleared).push(modifier);

  return { modifiers, cleared, unknown };
}

/** A registration without a title whose options come first (Node's `test({ skip: true }, function x() {})`). */
function optionsFirst(node: ts.CallExpression): boolean {
  const first = node.arguments[0] && skipParens(node.arguments[0]);

  return runner.functionTitles && first !== undefined && ts.isObjectLiteralExpression(first);
}

/**
 * The title of a registration: a literal written first, or, for a runner that titles a registration without one by
 * its function (Node), the name of that function: a named function expression, a function declaration or a constant
 * holding a function referred to by name (`test(addsOne)`). Undefined (dynamic) otherwise, an anonymous arrow
 * included.
 */
function registrationTitle(node: ts.CallExpression): string | undefined {
  const literal = literalString(node.arguments[0]);

  if (!runner.functionTitles) return literal;

  if (literal !== undefined && literal !== '') return literal;
  const first = node.arguments[0] && skipParens(node.arguments[0]);

  if (first === undefined) return undefined;

  // Node titles by the function when the title is not a non-empty string: `test(fn)`, `test({ skip }, fn)`,
  // `test('', fn)`, `test(undefined, fn)`, `test(1, fn)`.
  const firstIsFunction = functionName(first) !== undefined || isFunction(first);
  const notATitle =
    literal === '' ||
    ts.isObjectLiteralExpression(first) ||
    ts.isNumericLiteral(first) ||
    first.kind === ts.SyntaxKind.NullKeyword ||
    first.kind === ts.SyntaxKind.TrueKeyword ||
    first.kind === ts.SyntaxKind.FalseKeyword ||
    (ts.isIdentifier(first) && first.text === 'undefined');

  if (firstIsFunction) return functionName(first);

  if (!notATitle) return undefined;
  const fn = node.arguments
    .slice(1)
    .find((argument) => functionName(skipParens(argument)) !== undefined || isFunction(skipParens(argument)));

  return fn === undefined ? undefined : functionName(skipParens(fn));
}

/**
 * The name JavaScript gives a function an expression evaluates to: a named function expression, a function
 * declaration, or a constant holding a function (named after the constant unless it has its own name); undefined for
 * an anonymous function or anything else (`obj.method`).
 */
function functionName(value: ts.Expression): string | undefined {
  if (ts.isFunctionExpression(value)) return value.name?.text;

  if (!ts.isIdentifier(value) || runnerChecker === undefined) return undefined;
  const declaration = runnerChecker.getSymbolAtLocation(value)?.valueDeclaration;

  if (declaration && ts.isFunctionDeclaration(declaration)) return declaration.name?.text;

  if (
    declaration &&
    ts.isVariableDeclaration(declaration) &&
    ts.isIdentifier(declaration.name) &&
    declaration.initializer
  ) {
    const initializer = skipParens(declaration.initializer);

    // JavaScript names a function assigned to a variable after it, unless it has a name of its own.
    if (ts.isArrowFunction(initializer)) return declaration.name.text;

    if (ts.isFunctionExpression(initializer)) return initializer.name?.text ?? declaration.name.text;
  }

  return undefined;
}

/**
 * The callbacks of the subtests a test body registers through its context that do not run: skipped or todo by
 * their options (`t.test('x', { skip: true }, fn)`, with the runner's reading of option values) or chained
 * (`t.test.skip`, `t.test.todo`), and those whose options cannot be read, which may be skipped.
 */
function skippedSubtestBodies(
  body: ts.Node,
  checker: ts.TypeChecker,
): { skipped: ts.Node[]; unread: boolean; definite: ts.Node[]; todo: ts.Node[] } {
  if (!runner.testOptions) return { skipped: [], unread: false, definite: [], todo: [] };
  // Those that run though they gate nothing: todo, and not skipped.
  const todo: ts.Node[] = [];
  const skipped: ts.Node[] = [];
  // Those known not to run: skipped, not todo (which runs) nor those whose options cannot be read.
  const definite: ts.Node[] = [];
  let unread = false;

  for (const node of descendants(body)) {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) continue;
    const outer = node.expression;
    const chained =
      (outer.name.text === 'skip' || outer.name.text === 'todo') &&
      ts.isPropertyAccessExpression(outer.expression);
    const callee: ts.Expression = chained ? outer.expression : outer;

    if (
      !ts.isPropertyAccessExpression(callee) ||
      callee.name.text !== 'test' ||
      !ts.isIdentifier(callee.expression) ||
      !isTestContext(callee.expression, checker)
    )
      continue;
    const fn = node.arguments.findLast((argument) => isFunction(skipParens(argument)));
    const state = chained ? 'skipped' : subtestState(node, checker);

    if (state === 'runs' || !fn) continue;
    // A subtest that may or may not run is credited to no one, and leaves the test it is in unjudged.
    skipped.push(skipParens(fn));

    if (state === 'unknown') unread = true;

    // A todo subtest still runs (Node reports it `# TODO`), its side effects included: only a skipped one does not.
    const skip = chained
      ? outer.name.text === 'skip'
        ? 'skipped'
        : 'runs'
      : subtestState(node, checker, ['skip']);

    if (skip === 'skipped') definite.push(skipParens(fn));
    else if (skip === 'runs' && state === 'skipped') todo.push(skipParens(fn));
  }

  return { skipped, unread, definite, todo };
}

/**
 * The inline callbacks of the subtests a test body registers through a context (`t.test('x', (s) => …)`, nested
 * ones too) that may run: all but those known to be skipped (a todo runs, and options that cannot be read may let it).
 */
function runningSubtestCallbacks(
  body: ts.Node | undefined,
  checker: ts.TypeChecker,
): (ts.ArrowFunction | ts.FunctionExpression)[] {
  if (body === undefined) return [];
  const notRun = skippedSubtestBodies(body, checker).definite;
  const callbacks: (ts.ArrowFunction | ts.FunctionExpression)[] = [];

  for (const node of descendants(body)) {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) continue;
    const outer = node.expression;
    const callee =
      (outer.name.text === 'skip' || outer.name.text === 'todo') &&
      ts.isPropertyAccessExpression(outer.expression)
        ? outer.expression
        : outer;

    if (
      !ts.isPropertyAccessExpression(callee) ||
      callee.name.text !== 'test' ||
      !ts.isIdentifier(callee.expression) ||
      !isTestContext(callee.expression, checker)
    )
      continue;
    const fn = node.arguments.findLast((argument) => isFunction(skipParens(argument)));
    const callback = fn && skipParens(fn);

    if (callback && isFunction(callback) && !notRun.some((skipped) => contains(skipped, callback)))
      callbacks.push(callback);
  }

  return callbacks;
}

/**
 * Whether a subtest (`t.test(title, options, fn)`) runs, as Node reads its options: skipped or todo by an option set
 * to anything but `false` or `undefined`, also through a constant holding the object literal (`const o = { skip:
 * true }`); unknown when an option or the options object cannot be read.
 */
function subtestState(
  call: ts.CallExpression,
  checker: ts.TypeChecker,
  options: readonly string[] = ['skip', 'todo'],
): 'runs' | 'skipped' | 'unknown' {
  const resolve = (expression: ts.Expression): ts.Expression => {
    let value = skipParens(expression);

    for (let depth = 0; ts.isIdentifier(value) && depth < 10; depth++) {
      const declaration = checker.getSymbolAtLocation(value)?.valueDeclaration;

      if (
        !declaration ||
        !ts.isVariableDeclaration(declaration) ||
        (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) === 0 ||
        !declaration.initializer
      )
        break;
      value = skipParens(declaration.initializer);
    }

    return value;
  };
  let state: 'runs' | 'skipped' | 'unknown' = 'runs';

  for (const [index, argument] of call.arguments.entries()) {
    const raw = skipParens(argument);

    // The title, and the test function (inline or a local function passed by name).
    if ((index === 0 && ts.isStringLiteralLike(raw)) || isFunction(raw) || testFunction(raw, checker))
      continue;

    if (ts.isIdentifier(raw) && raw.text === 'undefined') continue;
    const value = resolve(raw);

    if (!ts.isObjectLiteralExpression(value)) {
      state = 'unknown';
      continue;
    }

    for (const property of value.properties) {
      const name =
        property.name && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name))
          ? property.name.text
          : undefined;

      if (!ts.isPropertyAssignment(property) || name === undefined) {
        state = 'unknown';
        continue;
      }

      if (!options.includes(name)) continue;
      const option = skipParens(property.initializer);

      if (
        option.kind === ts.SyntaxKind.FalseKeyword ||
        (ts.isIdentifier(option) && option.text === 'undefined') ||
        ts.isVoidExpression(option)
      )
        continue;

      if (
        option.kind === ts.SyntaxKind.TrueKeyword ||
        option.kind === ts.SyntaxKind.NullKeyword ||
        ts.isStringLiteralLike(option) ||
        ts.isNumericLiteral(option)
      )
        return 'skipped';
      state = 'unknown';
    }
  }

  return state;
}

/**
 * The function a registration runs as its test: written inline, or a function of the same file passed by name (a
 * declaration, or a constant holding a function or arrow).
 */
function testFunction(
  callback: ts.Expression | undefined,
  checker: ts.TypeChecker,
): ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration | undefined {
  const value = callback && skipParens(callback);

  if (value === undefined) return undefined;

  if (isFunction(value)) return value;

  if (!ts.isIdentifier(value)) return undefined;
  const declaration = checker.getSymbolAtLocation(value)?.valueDeclaration;

  if (!declaration || declaration.getSourceFile() !== value.getSourceFile()) return undefined;

  if (ts.isFunctionDeclaration(declaration) && declaration.body) return declaration;

  if (
    ts.isVariableDeclaration(declaration) &&
    (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0 &&
    declaration.initializer &&
    isFunction(skipParens(declaration.initializer))
  )
    return skipParens(declaration.initializer) as ts.ArrowFunction | ts.FunctionExpression;

  return undefined;
}

/**
 * Whether a registration's last argument is a callback static analysis cannot read (an imported function, a member,
 * the result of a call), rather than none at all (`it.todo('x')`, whose last argument is its title).
 */
function opaqueCallback(callback: ts.Expression | undefined): boolean {
  const value = callback && skipParens(callback);

  return (
    value !== undefined &&
    (ts.isIdentifier(value) ||
      ts.isPropertyAccessExpression(value) ||
      ts.isElementAccessExpression(value) ||
      ts.isCallExpression(value)) &&
    !(ts.isIdentifier(value) && value.text === 'undefined')
  );
}

/** A registration with the modifiers its options object sets added. */
function withOptions(node: ts.CallExpression, found: Registration | undefined): Registration | undefined {
  if (!found) return undefined;
  const { modifiers, cleared } = registrationOptions(node);

  if (modifiers.length === 0 && cleared.length === 0) return found;

  // Vitest spreads the options over the chained modifiers of this registration (an enclosing suite's are merged
  // later and still apply); Node keeps a chained modifier whatever the options say.
  return {
    ...found,
    modifiers: [
      ...new Set([
        ...found.modifiers.filter((modifier) => runner.chainedModifiersWin || !cleared.includes(modifier)),
        ...modifiers,
      ]),
    ],
  };
}

/** Vitest takes `(name, fn, timeout | options)` as well as `(name, options, fn)`: the callback is the last function. */
function callbackArgument(node: ts.CallExpression): ts.Expression | undefined {
  const after = node.arguments.slice(1);
  const inline = after.findLast((argument) => isFunction(skipParens(argument)));

  if (inline) return inline;
  // By role, not position: a function passed by name may be followed by a timeout (`it('x', check, 1000)`) and
  // preceded by options (`test('x', { skip }, check)`).
  const candidates = after.filter((argument) => {
    const value = skipParens(argument);

    return !numericLiteral(value) && !ts.isObjectLiteralExpression(value) && !ts.isStringLiteralLike(value);
  });
  const resolved =
    runnerChecker === undefined
      ? undefined
      : candidates.findLast(
          (argument) => testFunction(argument, runnerChecker as ts.TypeChecker) !== undefined,
        );

  return resolved ?? candidates.at(-1) ?? node.arguments.at(-1);
}

/**
 * Whether a call makes a registration function instead of registering (`test.skipIf(cond)` in
 * `test.skipIf(cond)('name', fn)`): the call that uses its result registers.
 */
function makesRegistration(node: ts.CallExpression): boolean {
  return ts.isCallExpression(node.parent) && node.parent.expression === node;
}

/**
 * The member a registration call gets its registration function from: `it.each` in `it.each(table)(name, fn)`, and in
 * the tagged template form `it.each\`table\`(name, fn)`; undefined for a direct call.
 */
function registrationFactory(node: ts.CallExpression): ts.Expression | undefined {
  if (ts.isCallExpression(node.expression)) return node.expression.expression;

  return ts.isTaggedTemplateExpression(node.expression) ? node.expression.tag : undefined;
}

/**
 * Registration factories (`.each(table)`, `.for(table)`, `.skipIf(cond)`, `.runIf(cond)` in Vitest) return the
 * function that registers.
 */
function testRegistration(node: ts.CallExpression): Registration | undefined {
  return withOptions(node, plainTestRegistration(node));
}

function plainTestRegistration(node: ts.CallExpression): Registration | undefined {
  const direct = makesRegistration(node) ? undefined : registration(node, runner.tests);

  if (direct && Array.isArray(direct))
    return { name: registrationTitle(node), callback: callbackArgument(node), modifiers: direct };

  const factory = registrationFactory(node);

  if (factory) {
    const resolved = runnerExport(factory);
    const chain = resolved?.chain ?? [];
    const root = resolved?.name;

    if (root && runner.tests.has(root) && chain.some((name) => runner.registrationFactories.has(name))) {
      const eachModifiers = chain.filter((name): name is TestCaseType['modifiers'][number] =>
        runner.modifiers.has(name),
      );

      if (chain.some((name) => runner.tableFactories.has(name)) && !eachModifiers.includes('each'))
        eachModifiers.push('each');
      const implied = runner.shorthands.get(root);

      if (implied !== undefined && !eachModifiers.includes(implied)) eachModifiers.unshift(implied);

      if (chain.some((name) => runner.expectedFailure.has(name))) eachModifiers.push('expected_failure');

      return {
        name: registrationTitle(node),
        callback: callbackArgument(node),
        modifiers: eachModifiers,
      };
    }
  }

  return undefined;
}

function describeRegistration(node: ts.CallExpression): Registration | undefined {
  return withOptions(node, plainDescribeRegistration(node));
}

function plainDescribeRegistration(node: ts.CallExpression): Registration | undefined {
  const direct = makesRegistration(node) ? undefined : registration(node, runner.suites);

  if (direct && Array.isArray(direct)) {
    return { name: registrationTitle(node), callback: callbackArgument(node), modifiers: direct };
  }

  const factory = registrationFactory(node);

  if (!factory) return undefined;
  const resolved = runnerExport(factory);
  const chain = resolved?.chain ?? [];
  const root = resolved?.name;

  if (!root || !runner.suites.has(root) || !chain.some((name) => runner.registrationFactories.has(name)))
    return undefined;
  const eachModifiers = chain.filter((name): name is TestCaseType['modifiers'][number] =>
    runner.modifiers.has(name),
  );

  if (chain.some((name) => runner.tableFactories.has(name)) && !eachModifiers.includes('each'))
    eachModifiers.push('each');
  const implied = runner.shorthands.get(root);

  if (implied !== undefined && !eachModifiers.includes(implied)) eachModifiers.unshift(implied);

  return {
    name: registrationTitle(node),
    callback: callbackArgument(node),
    modifiers: eachModifiers,
  };
}

const runnerAliases = new WeakMap<ts.SourceFile, Map<string, string>>();

/**
 * The export of the test runner's modules a local name stands for: itself, or the name imported as it
 * (`import { it as vIt } from 'vitest'`).
 */
function runnerName(identifier: ts.Identifier): string {
  const source = identifier.getSourceFile();
  // When judging what collection code may run (`strictRunnerNames`), a name the file declares itself at any depth
  // (`const beforeEach = sharedSuite` in a describe callback, a parameter named `it`) stands for that declaration,
  // not for the runner's API of the same name. Recognising registrations keeps reading such a name as the runner's
  // (a shared suite's `(it) => it('x', …)`), so their tests are still inventoried.
  const symbol = strictRunnerNames ? runnerChecker?.getSymbolAtLocation(identifier) : undefined;
  const own = symbol?.declarations?.find(
    (declaration) =>
      declaration.getSourceFile() === source &&
      !ts.isImportSpecifier(declaration) &&
      !ts.isImportClause(declaration) &&
      !ts.isNamespaceImport(declaration) &&
      !ts.isExportSpecifier(declaration) &&
      !ambientDeclaration(declaration),
  );

  if (own !== undefined && !ts.isSourceFile(own.parent?.parent?.parent ?? own)) {
    if ((!ts.isVariableDeclaration(own) && !ts.isBindingElement(own)) || resolvingDeclarations.has(own))
      return NOT_RUNNER;
    resolvingDeclarations.add(own);

    try {
      return resolveDeclaration(own);
    } finally {
      resolvingDeclarations.delete(own);
    }
  }
  let aliases = runnerAliases.get(source);

  if (!aliases) {
    aliases = new Map();

    // A name the file binds itself, or imports from elsewhere, is the runner's only when it stands for the runner's
    // API (`export const test = base.extend(…)`, `export { it } from 'vitest'`), followed lazily in `bindings`; a
    // function of its own (`export function beforeEach() {}`) is not. Ambient declarations bind nothing.
    const bindings = new Map<string, ts.Identifier>();
    runnerBindings.set(source, bindings);

    for (const statement of source.statements) {
      if (
        ts.isImportDeclaration(statement) &&
        !(
          ts.isStringLiteral(statement.moduleSpecifier) && runner.modules.has(statement.moduleSpecifier.text)
        ) &&
        statement.importClause &&
        !statement.importClause.isTypeOnly
      ) {
        const clause = statement.importClause;

        if (clause.name) bindings.set(clause.name.text, clause.name);

        if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings))
          aliases.set(clause.namedBindings.name.text, NOT_RUNNER);
        else if (clause.namedBindings)
          for (const element of clause.namedBindings.elements)
            if (!element.isTypeOnly) bindings.set(element.name.text, element.name);
      } else if (
        (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
        statement.name &&
        (ts.getCombinedModifierFlags(statement) & ts.ModifierFlags.Ambient) === 0
      )
        aliases.set(statement.name.text, NOT_RUNNER);
      else if (
        ts.isVariableStatement(statement) &&
        !statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword)
      ) {
        const bind = (name: ts.BindingName): void => {
          if (ts.isIdentifier(name)) bindings.set(name.text, name);
          else for (const element of name.elements) if (!ts.isOmittedExpression(element)) bind(element.name);
        };

        for (const declaration of statement.declarationList.declarations) bind(declaration.name);
      }
    }

    for (const statement of source.statements) {
      const bindings = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings : undefined;

      if (
        !bindings ||
        !ts.isStringLiteral((statement as ts.ImportDeclaration).moduleSpecifier) ||
        !runner.modules.has(((statement as ts.ImportDeclaration).moduleSpecifier as ts.StringLiteral).text)
      )
        continue;

      if (ts.isNamespaceImport(bindings)) aliases.set(bindings.name.text, NAMESPACE);
      else
        for (const element of bindings.elements)
          if (element.propertyName) aliases.set(element.name.text, exportName(element.propertyName.text));
    }

    // The same bindings through a top-level CommonJS `require` (`const { test, describe: d } = require('node:test')`,
    // `const test = require('node:test')`, which is the module's default export).
    for (const statement of source.statements) {
      if (!ts.isVariableStatement(statement)) continue;

      for (const declaration of statement.declarationList.declarations) {
        const loaded = staticRunnerRequire(declaration);

        if (loaded === undefined || !runner.modules.has(loaded)) continue;

        if (ts.isIdentifier(declaration.name)) {
          // `require('node:test').describe` binds that member.
          aliases.set(declaration.name.text, requiredRunnerMember(declaration.initializer as ts.Expression));
        } else if (ts.isObjectBindingPattern(declaration.name))
          for (const element of declaration.name.elements)
            aliases.set(
              (element.name as ts.Identifier).text,
              requiredExportName(((element.propertyName ?? element.name) as ts.Identifier).text),
            );
      }
    }

    // A default import of the runner's module (`import check from 'node:test'`) is its default export, if it has one.
    for (const statement of source.statements) {
      const clause = ts.isImportDeclaration(statement) ? statement.importClause : undefined;

      if (
        clause?.name &&
        !clause.isTypeOnly &&
        ts.isStringLiteral((statement as ts.ImportDeclaration).moduleSpecifier) &&
        runner.modules.has(((statement as ts.ImportDeclaration).moduleSpecifier as ts.StringLiteral).text)
      )
        aliases.set(clause.name.text, runner.defaultExport ?? NOT_RUNNER);
    }
    runnerAliases.set(source, aliases);
  }

  const known = aliases.get(identifier.text);

  if (known !== undefined) return known;
  const binding = runnerBindings.get(source)?.get(identifier.text);

  if (binding === undefined) return identifier.text;
  const resolved = resolveBinding(binding);
  aliases.set(identifier.text, resolved);

  return resolved;
}

const runnerBindings = new WeakMap<ts.SourceFile, Map<string, ts.Identifier>>();
/** Whether `runnerName` reads names declared in the file as their declarations, for judging collection code. */
let strictRunnerNames = false;
/** Declarations being followed by `runnerName`, so that names declared in terms of each other end. */
const resolvingDeclarations = new Set<ts.Declaration>();

/** Whether a declaration only describes a value that exists elsewhere (`declare`, `declare global`, `.d.ts`). */
function ambientDeclaration(declaration: ts.Node): boolean {
  if (declaration.getSourceFile().isDeclarationFile) return true;

  for (let current: ts.Node | undefined = declaration; current; current = current.parent)
    if (
      (ts.isVariableStatement(current) ||
        ts.isFunctionDeclaration(current) ||
        ts.isClassDeclaration(current) ||
        ts.isModuleDeclaration(current) ||
        ts.isEnumDeclaration(current)) &&
      current.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword)
    )
      return true;

  return false;
}
/** Bindings being followed, so that names bound to each other in a cycle end. */
const resolvingBindings = new Set<ts.Identifier>();
/** Declaration files of the runner's packages. */
const RUNNER_PACKAGE = /[\\/]node_modules[\\/](?:vitest|@vitest[\\/]|@jest[\\/]|@types[\\/]jest|jest)/;

/** Whether a declaration file declares the runner's API: in a runner's package, or one the provider names. */
function runnerDeclarationFile(fileName: string): boolean {
  if (RUNNER_PACKAGE.test(fileName)) return true;
  const posix = fileName.split('\\').join('/');

  return runner.declarationFiles.some((file) => posix.endsWith(`/node_modules/${file}`));
}

/**
 * The runner export a name bound in a file stands for, or `NOT_RUNNER`: an import from a local module is followed
 * to what it is there, a constant to its value (`base.extend(…)` and other `.extend` chains of a registration
 * function, or another name), and a re-export of the runner's module to the export it names.
 */
function resolveBinding(name: ts.Identifier): string {
  if (resolvingBindings.has(name)) {
    provisionalAnswers++;

    return NOT_RUNNER;
  }
  resolvingBindings.add(name);

  try {
    const parent = name.parent;

    if (ts.isVariableDeclaration(parent) || ts.isBindingElement(parent)) return resolveDeclaration(parent);

    if (!ts.isImportSpecifier(parent) && !ts.isImportClause(parent)) return NOT_RUNNER;
    const exported = ts.isImportSpecifier(parent) ? (parent.propertyName ?? parent.name).text : 'default';
    const symbol = runnerChecker?.getSymbolAtLocation(name);
    let target: ts.Symbol | undefined;

    try {
      target =
        symbol && symbol.flags & ts.SymbolFlags.Alias ? runnerChecker?.getAliasedSymbol(symbol) : symbol;
    } catch {
      target = undefined;
    }
    const declaration = target?.declarations?.[0];

    if (declaration) {
      const file = declaration.getSourceFile();

      if (file.isDeclarationFile || file.fileName.split(/[\\/]/).includes('node_modules'))
        return runnerDeclarationFile(file.fileName) ? (target?.name ?? NOT_RUNNER) : NOT_RUNNER;

      return resolveDeclaration(declaration);
    }
    // The checker could not follow it (the runner's types are not installed): a local module that re-exports the
    // runner's module hands out the runner's name.
    let importDeclaration: ts.Node = parent;

    while (!ts.isImportDeclaration(importDeclaration) && importDeclaration.parent)
      importDeclaration = importDeclaration.parent;
    const moduleSymbol = ts.isImportDeclaration(importDeclaration)
      ? runnerChecker?.getSymbolAtLocation(importDeclaration.moduleSpecifier)
      : undefined;
    const moduleFile = moduleSymbol?.valueDeclaration;

    if (!moduleFile || !ts.isSourceFile(moduleFile)) return NOT_RUNNER;

    for (const statement of moduleFile.statements)
      if (
        ts.isExportDeclaration(statement) &&
        !statement.isTypeOnly &&
        statement.moduleSpecifier &&
        ts.isStringLiteral(statement.moduleSpecifier) &&
        runner.modules.has(statement.moduleSpecifier.text)
      ) {
        const clause = statement.exportClause;

        if (!clause) return exported;

        if (ts.isNamedExports(clause))
          for (const element of clause.elements)
            if (element.name.text === exported) return (element.propertyName ?? element.name).text;
      }

    return NOT_RUNNER;
  } finally {
    resolvingBindings.delete(name);
  }
}

/**
 * What a name destructured from the runner's namespace stands for (`const { it: check } = v`, also through a name
 * bound to the namespace): the export its key names. Anything else (a default, a rest element, a key not written
 * as a name, a pattern over another value) is `NOT_RUNNER`.
 */
function resolveBindingElement(element: ts.BindingElement): string {
  const key = element.propertyName ?? element.name;
  const pattern = element.parent;

  if (
    element.dotDotDotToken ||
    element.initializer ||
    !(ts.isIdentifier(key) || ts.isStringLiteral(key)) ||
    !ts.isObjectBindingPattern(pattern)
  )
    return NOT_RUNNER;
  const holder = pattern.parent;
  let source: string;

  // `const { describe: group } = require('node:test')` binds the export its key names.
  if (
    runner.modules.has(staticRunnerRequire(holder) ?? '') &&
    !ts.isPropertyAccessExpression(
      skipParens((holder as ts.VariableDeclaration).initializer as ts.Expression),
    )
  )
    return requiredExportName(key.text);

  if (ts.isBindingElement(holder)) source = resolveBindingElement(holder);
  else if (
    ts.isVariableDeclaration(holder) &&
    (ts.getCombinedNodeFlags(holder) & ts.NodeFlags.Const) !== 0 &&
    holder.initializer &&
    ts.isIdentifier(skipParens(holder.initializer))
  )
    source = runnerName(skipParens(holder.initializer) as ts.Identifier);
  else return NOT_RUNNER;

  return source === NAMESPACE ? key.text : NOT_RUNNER;
}

/** What a declaration a name resolves to stands for (see `resolveBinding`). */
function resolveDeclaration(declaration: ts.Declaration): string {
  if (ts.isBindingElement(declaration)) return resolveBindingElement(declaration);

  // `const test = require('node:test')` is the module's default export; `require('node:test').describe` that member.
  if (ts.isVariableDeclaration(declaration) && runner.modules.has(staticRunnerRequire(declaration) ?? '')) {
    return requiredRunnerMember(declaration.initializer as ts.Expression);
  }

  if (ts.isExportSpecifier(declaration)) {
    const exportDeclaration = declaration.parent.parent;
    const local = declaration.propertyName ?? declaration.name;

    if (exportDeclaration.moduleSpecifier && ts.isStringLiteral(exportDeclaration.moduleSpecifier))
      return runner.modules.has(exportDeclaration.moduleSpecifier.text) && ts.isIdentifier(local)
        ? local.text
        : NOT_RUNNER;

    return ts.isIdentifier(local) ? runnerName(local) : NOT_RUNNER;
  }

  if (ts.isImportSpecifier(declaration))
    return ts.isStringLiteral(declaration.parent.parent.parent.moduleSpecifier) &&
      runner.modules.has(declaration.parent.parent.parent.moduleSpecifier.text)
      ? exportName((declaration.propertyName ?? declaration.name).text)
      : resolveBinding(declaration.name);

  if (
    !ts.isVariableDeclaration(declaration) ||
    (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) === 0 ||
    !declaration.initializer
  )
    return NOT_RUNNER;
  let value = skipParens(declaration.initializer);

  // `base.extend({ … })`, `base.extend(…).extend(…)`: a registration function with fixtures.
  while (
    ts.isCallExpression(value) &&
    ts.isPropertyAccessExpression(skipParens(value.expression)) &&
    (skipParens(value.expression) as ts.PropertyAccessExpression).name.text === 'extend'
  )
    value = skipParens((skipParens(value.expression) as ts.PropertyAccessExpression).expression);
  // The members read on the way to the name the value starts from, from that name outwards.
  const members: string[] = [];
  let base: ts.Expression = value;

  while (ts.isPropertyAccessExpression(base) || ts.isElementAccessExpression(base)) {
    const member = memberName(base);

    if (member === undefined) return NOT_RUNNER;
    members.unshift(member);
    base = skipParens(base.expression);
  }

  if (!ts.isIdentifier(base)) return NOT_RUNNER;
  let resolved = runnerName(base);

  // A member of the runner's namespace (`const test = v.test`, `v.test.extend(…)`) is that export.
  if (resolved === NAMESPACE && members.length > 0) resolved = members.shift() as string;

  // A test or suite registration function with modifiers (`const test = it.concurrent`, `describe.skip`) stands for
  // it with them, written `it.concurrent` (see `runnerExport`); a factory (`it.each`, `it.skipIf`) or any other
  // member does not.
  if (members.length > 0) {
    const root = resolved.split('.')[0] ?? '';

    if (
      !(runner.tests.has(root) || runner.suites.has(root)) ||
      members.some(
        (member) =>
          (!runner.modifiers.has(member) && !runner.expectedFailure.has(member)) ||
          runner.registrationFactories.has(member) ||
          runner.tableFactories.has(member),
      )
    )
      return NOT_RUNNER;
    resolved = [resolved, ...members].join('.');
  }

  // A plain alias (`const it = vit`) stands for whatever its value is; an `.extend` chain only for a test or suite
  // registration function.
  if (value === skipParens(declaration.initializer)) return resolved;
  const root = resolved.split('.')[0] ?? '';

  return runner.tests.has(root) || runner.suites.has(root) ? resolved : NOT_RUNNER;
}

/**
 * What `require('node:test')` or a member of it stands for: the module's default export (or its namespace), the
 * member read (`.describe`, `['describe']`), a test or suite registration with modifiers read on it
 * (`['describe']['skip']`, `.it.only`, written `describe.skip` as `runnerExport` reads it), or nothing of the
 * runner's for anything else. `default` is no member of a required module: CommonJS has no default export, and
 * `require('node:test').default` is undefined. A computed member is not read (see `computedRunnerMember`).
 */
function requiredRunnerMember(initializer: ts.Expression): string {
  const members = readMembers(initializer);

  if (members.length === 0) return runner.defaultExport ?? NAMESPACE;
  const [first, ...rest] = members as [string, ...string[]];

  if (first === COMPUTED_MEMBER || first === 'default' || rest.includes(COMPUTED_MEMBER)) return NOT_RUNNER;

  return rest.length === 0 ? first : withModifiers(first, rest);
}

/**
 * `name` with the members `modifiers` read on it (`describe` with `skip` is `describe.skip`), when `name` registers a
 * test or a suite and every member is one of its modifiers; `NOT_RUNNER` otherwise (a factory such as `it.each`, an
 * unknown member).
 */
function withModifiers(name: string, modifiers: readonly string[]): string {
  const root = name.split('.')[0] ?? '';

  if (
    !(runner.tests.has(root) || runner.suites.has(root)) ||
    modifiers.some(
      (member) =>
        (!runner.modifiers.has(member) && !runner.expectedFailure.has(member)) ||
        runner.registrationFactories.has(member) ||
        runner.tableFactories.has(member),
    )
  )
    return NOT_RUNNER;

  return [name, ...modifiers].join('.');
}

/**
 * An export of the runner's module by the name an ES module import reads it under: `default` (`import { default as
 * check }`, `nt.default` with `nt` a namespace import) is the export the default stands for (Node's `test`). Not for
 * a `require`, see `requiredExportName`.
 */
function exportName(name: string): string {
  return name === 'default' && runner.defaultExport !== undefined ? runner.defaultExport : name;
}

/**
 * A member of the runner's module by the name a CommonJS `require` reads it under (`const { describe } =
 * require('node:test')`). `default` is nothing: CommonJS has no default export, so `require('node:test').default`
 * and `const { default: check } = require('node:test')` are undefined, and calling them registers nothing.
 */
function requiredExportName(name: string): string {
  return name === 'default' ? NOT_RUNNER : name;
}

/** What `runnerName` returns for a name the file binds to something other than the runner's API. */
const NOT_RUNNER = '#not-runner';

/** What `runnerName` returns for a namespace import of the runner (`import * as vitest from 'vitest'`). */
const NAMESPACE = '*';

/**
 * The runner export an expression starts from, with the members accessed on it (`[ 'each', 'skip' ]` for
 * `it.skip.each`, outermost first): through aliases (`import { it as row }`) and namespace imports
 * (`vitest.it.each`). Undefined when it does not start from a name, or a member is not a plain name.
 */
function runnerExport(expression: ts.Expression): { name: string; chain: string[] } | undefined {
  const chain: string[] = [];
  let current = expression;

  // `test.skip` and `test['skip']` alike; a member read by a key that is not a literal is not known.
  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
    const member = memberName(current);

    if (member === undefined) return undefined;
    chain.push(member);
    current = current.expression;
  }

  if (!ts.isIdentifier(current)) return undefined;
  const name = runnerName(current);

  // An alias of a registration function with modifiers (`const test = it.concurrent`): its members come first.
  if (name !== NAMESPACE && name.includes('.')) {
    const [root, ...members] = name.split('.');

    return { name: root ?? name, chain: [...chain, ...members.reverse()] };
  }

  if (name !== NAMESPACE) return defaultExportMember({ name, chain });
  const member = chain.pop();

  return member === undefined ? undefined : defaultExportMember({ name: exportName(member), chain });
}

/**
 * The runner's API reached as a member of its default export (Node's `test.describe`, `test.it`, `test.before`, which
 * are the same functions as the named exports); other members (`test.skip`) stay in the chain as modifiers.
 */
function defaultExportMember(resolved: { name: string; chain: string[] }): { name: string; chain: string[] } {
  const member = resolved.chain.at(-1);

  if (runner.defaultExport === undefined || resolved.name !== runner.defaultExport || member === undefined)
    return resolved;

  // A modifier of the registration itself (`test.skip`, `test.only`, `test.todo`) stays in the chain.
  if (runner.modifiers.has(member) || runner.expectedFailure.has(member)) return resolved;

  // Any other member is an export of its own (`test.describe`, `test.before`; `test.mock`, `test.snapshot`,
  // `test.run` or anything unknown), never the registration of a test.
  return { name: member, chain: resolved.chain.slice(0, -1) };
}

/** The modifiers of a call to one of `names` (`it.skip(...)`), or undefined when it calls none of them. */
function registration(node: ts.CallExpression, names: Set<string>): TestCaseType['modifiers'] | undefined {
  const resolved = runnerExport(node.expression);

  if (resolved === undefined) return undefined;
  const { name, chain } = resolved;

  // `test.extend({ … })` makes a registration function with fixtures; it registers nothing itself.
  if (!names.has(name) || chain.includes('extend')) return undefined;
  const found = chain.filter((member): member is TestCaseType['modifiers'][number] =>
    runner.modifiers.has(member),
  );
  // `xit(...)` is `it.skip(...)`.
  const implied = runner.shorthands.get(name);

  if (chain.some((member) => runner.expectedFailure.has(member))) found.push('expected_failure');

  return implied !== undefined && !found.includes(implied) ? [implied, ...found] : found;
}

/** `readTest`, with a function the test's callback names (`it('x', check)`) read as that callback. */
function analyzeTest(...args: Parameters<typeof readTest>): TestCaseType {
  const previous = contextCallback;
  const previousIndex = contextCallbackIndex;
  const [registrationCall, info, , , , ctx] = args;
  const callback = info.callback && skipParens(info.callback);
  const fn =
    callback !== undefined && !isFunction(callback) ? testFunction(callback, ctx.checker) : undefined;
  const index = runner.testContext ? registrationContextIndex(registrationCall) : undefined;
  // Read as this registration hands it: the context at its position, none for a table row. A function registered
  // both ways is not read as having a context (`readTest` leaves the registration that hands one inconclusive).
  contextCallback =
    fn !== undefined && index !== undefined && !contextIndexConflict(fn, ctx.checker) ? fn : undefined;
  contextCallbackIndex = index;

  try {
    return readTest(...args);
  } finally {
    contextCallback = previous;
    contextCallbackIndex = previousIndex;
  }
}

function readTest(
  registrationCall: ts.CallExpression,
  info: Registration,
  suitePath: string[],
  file: string,
  mocks: MockRecord[],
  ctx: Ctx,
  inexact?: TestCaseType['inexactName'],
  conditional = false,
  tableTitles: number[] = [],
  optionsUnknown = false,
  emptyTable = false,
): TestCaseType {
  const { checker, root } = ctx;
  const source = registrationCall.getSourceFile();
  // The test's function: written inline, or a local function passed by name (`it('x', check)`), read as its body.
  const testFn = testFunction(info.callback, checker);
  const callback = testFn ?? info.callback;
  const name = info.name ?? '<dynamic test>';
  const body = testFn?.body;
  // A callback passed some other way (an imported function, a call's result) cannot be read: the test is not
  // judged empty for it.
  const unreadCallbackArgument = testFn === undefined && opaqueCallback(info.callback);
  // The test's context, for a runner that hands one (Node's `t`, Vitest's `ctx`; not Jest's `done`), at the position
  // its callback takes it: a table row comes first with `each`, before the context with Vitest's `test.for`.
  const contextIndex = runner.testContext ? registrationContextIndex(registrationCall) : undefined;
  // A function registered elsewhere with a table row (or the context elsewhere) has no known context here.
  const contextNode =
    contextIndex !== undefined && !(testFn !== undefined && contextIndexConflict(testFn, checker))
      ? testFn?.parameters[contextIndex]
      : undefined;
  // Safety net: the context (or a member destructured from it, an alias, a cast) used in any way but a direct member
  // call the inventory reads (`t.assert.equal(…)`, `t.mock.fn()`, `t.test(…)`, `ctx.expect(…)`) may hold assertions
  // the inventory does not see, whatever is known of where it goes.
  const escapedContext =
    testFn !== undefined &&
    contextIndex !== undefined &&
    // Registered elsewhere with a table row or the context elsewhere: not known which it gets here.
    (contextIndexConflict(testFn, checker) ||
      (contextNode !== undefined
        ? contextUseUnfollowed(testFn, contextNode, checker)
        : readsArguments(testFn)) ||
      // The subtests it runs are part of it: each one's own context counts too (`t.test('x', (s) => fn.call(s))`).
      runningSubtestCallbacks(body, checker).some((callback) =>
        callback.parameters[0] !== undefined
          ? contextUseUnfollowed(callback, callback.parameters[0], checker)
          : readsArguments(callback),
      ));
  const nodes = body ? descendants(body) : [];
  const contextParameter =
    contextNode && ts.isIdentifier(contextNode.name)
      ? checker.getSymbolAtLocation(contextNode.name)
      : undefined;
  const contextParameters = contextParameter
    ? subtestContexts(contextParameter, nodes, checker)
    : new Set<ts.Symbol>();
  const analysis = body
    ? analyzeBody(
        body,
        ctx,
        (node) => isContextAssertion(node, contextParameters, checker),
        setupRenders(source, ctx)
          .filter(
            ({ node, call }) => !contains(body, node) && !contains(body, call) && runsBefore(call, body),
          )
          .map(({ node }) => node),
        setupWriteNodes(source, checker)
          .filter(({ node, scope }) => !contains(body, node) && runsBefore(scope, body))
          .map(({ node }) => documentWriteOf(node, source, checker))
          .filter((write): write is DocumentWrite => write !== undefined)
          .map((write) => ({ ...write, end: Number.NEGATIVE_INFINITY })),
        false,
      )
    : undefined;
  // What the test runs cannot all be read (its callback, or a subtest that may not run): never judged empty.
  const unreadCallback = unreadCallbackArgument || analysis?.unreadSubtests === true;
  const assertions = analysis?.assertions ?? [];
  const unresolvedImports = analysis?.unresolvedImports ?? new Set<string>();
  const calledSymbols = [...new Set(analysis?.calls.map((call) => call.target.symbol))];
  const relativeFile = toPosixRelative(root, file);
  const allCalls = (analysis?.calls ?? []).map((entry) => {
    const { node, target } = entry;

    return {
      symbol: target.symbol,
      // A helper's or a method's arguments are not the project function's, so they say nothing about its inputs.
      // Neither are a JSX element's props, which the component takes as one object.
      args:
        target.ownArgs && !ts.isTaggedTemplateExpression(node) && !isJsxInvocation(node)
          ? argumentsOf(node).map(literalArgument)
          : [],
      asserted:
        target.assertedInside ||
        (target.flowsToResult &&
          analysis?.asserted.has(node) === true &&
          !(target.passThrough && analysis.outputOnly.has(node)) &&
          keysMatch(analysis.assertedKeys.get(node), target)) ||
        analysis?.observed.has(entry) === true,
      location: location(source, node, relativeFile),
      reachedVia: [...(analysis?.reached.get(entry) ?? [])].sort(),
    };
  });
  // A component a local function of the body renders is recorded twice, once where the function is written and once
  // where it is called (`const make = () => <Dialog />; render(make())`): keep the call, with either one's check.
  const entries = analysis?.calls ?? [];
  const duplicateOf = entries.map((entry) => {
    if (!body || !isJsxInvocation(entry.node)) return -1;
    const fn = enclosingFunction(entry.node, body);

    return fn && isFunctionLike(fn) && fn.body
      ? entries.findIndex(
          (other) =>
            other !== entry &&
            other.target.symbol === entry.target.symbol &&
            isInvocation(other.node) &&
            helperBody(other.node, ctx) === fn.body,
        )
      : -1;
  });
  const targetCalls = allCalls
    .map((call, index) => ({
      ...call,
      asserted:
        call.asserted ||
        duplicateOf.some(
          (original, duplicate) => original === index && allCalls[duplicate]?.asserted === true,
        ),
    }))
    .filter((_, index) => (duplicateOf[index] ?? -1) < 0)
    // A route is evidence only where no assertion is linked to the call.
    .map(({ reachedVia, ...call }): TestCaseType['targetCalls'][number] =>
      call.asserted || reachedVia.length === 0 ? call : { ...call, reachedVia },
    );
  // Tautological only when every compared value (subject and expected) is a compile-time
  // constant; runtime values such as process.env or non-project call results are not.
  // Only type-level checks: Vitest's `expectTypeOf`/`assertType`, or no runtime assertion but a type check written
  // as a type alias (`type _ = Expect<Equal<A, B>>`) or a call with type arguments (`assertEqual<A, B>(true)`).
  const typeLevel =
    (assertions.length > 0 && assertions.every(isTypeLevelAssertion)) ||
    (assertions.length === 0 && body !== undefined && hasTypeOnlyCheck(body));
  // Type-level checks compare types, not values, so they are neither constant nor about a value.
  const comparisons = assertions.filter(
    (assertion) => !isAssertionCountCall(assertion) && !isTypeLevelAssertion(assertion),
  );
  const tautological =
    comparisons.length > 0 &&
    comparisons.every((assertion) =>
      comparedValues(assertion).every((value) => isCompileTimeConstant(value, checker)),
    );
  const applicableMocks = mocks.filter((mock) => mockApplies(mock, registrationCall, callback));
  const usesMocks = applicableMocks.length > 0;
  const mockedTarget = applicableMocks.some((mock) =>
    mock.through === undefined
      ? mock.targets.some((target) => calledSymbols.includes(target))
      : // A wrapper (`mock.fn(original)`) mocks its original once it is used, never for a wrapper only configured.
        wrapperUsed(mock.through, checker) && mock.targets.some((target) => calledSymbols.includes(target)),
  );
  const usesSnapshots = nodes.some(
    (node) =>
      ts.isCallExpression(node) &&
      /\.(toMatchSnapshot|toMatchInlineSnapshot|toMatchFileSnapshot)\s*\(/.test(node.getText()),
  );
  const fakeTimers = nodes.some(
    (node) => ts.isCallExpression(node) && node.getText().includes('useFakeTimers'),
  );
  const nondeterminism = [...new Set(nodes.flatMap((node) => nondeterminismFor(node, fakeTimers)))];
  const suspicions: TestCaseType['suspicions'] = [];
  // Assertions through the context may be unseen: inconclusive, unless the test is linked to project code anyway.
  const contextHidesAssertions = escapedContext && !targetCalls.some((call) => call.asserted);
  // An assertion on what a closure handed to project code writes (`compose([mw])(ctx)` with `mw` setting `called`):
  // the project call may well decide it, though the link is not shown. Inconclusive, never disconnected.
  const sideEffectLink =
    body !== undefined &&
    !targetCalls.some((call) => call.asserted) &&
    assertionReadsProjectSideEffect(
      assertions,
      (analysis?.calls ?? []).map((entry) => entry.node),
      body,
      checker,
      (call) => resolveProjectCall(call, checker, ctx.projectSet, root) !== undefined,
    );

  if (
    assertions.length === 0 &&
    !typeLevel &&
    !unreadCallback &&
    !analysis?.helperAsserts &&
    !analysis?.assertionsUnknown &&
    !escapedContext &&
    !callsHelperWithAssertion(body, source, checker)
  )
    suspicions.push('no_assertion');

  if (tautological && !unreadCallback && !escapedContext) suspicions.push('tautological_assertion');
  // Code that runs when the file loads (outside any function), its own or that of the local modules it imports,
  // runs before every test in it.
  const loading = fileLoadReach(source, ctx);
  const opaque =
    analysis?.opaque === true || loading.opaque || unreadCallback || contextHidesAssertions || sideEffectLink;
  const unresolved = unresolvedImports.size > 0 || loading.unresolved;

  // An unresolved import, a child process or a dynamic import may well reach project code: absence is not proven.
  // Inside a function that registers tests with values its caller supplies (a shared or parameterized suite), what a
  // test calls is decided at the call site, which may be another file.
  const callerSupplied =
    calledSymbols.length === 0 && body !== undefined && usesSuiteParameters(registrationCall, body, checker);

  if (typeLevel) suspicions.push('type_level_only');
  else if (callerSupplied) suspicions.push('caller_supplied');
  else if (calledSymbols.length === 0 && !unresolved && !opaque) suspicions.push('target_not_called');

  if (mockedTarget) suspicions.push('unconditional_mock');

  if (unresolved) suspicions.push('unresolved_import');

  if (opaque) suspicions.push('opaque_call');

  if (analysis?.progressOnly) suspicions.push('progress_only');

  if (!targetCalls.some((call) => call.asserted) && targetCalls.some((call) => call.reachedVia !== undefined))
    suspicions.push('reachable_by_name');

  return {
    id: testId(toPosixRelative(root, file), suitePath, name),
    file: toPosixRelative(root, file),
    name,
    suitePath,
    location: location(source, registrationCall, relativeFile),
    modifiers: [...new Set(info.modifiers)],
    assertionCount: assertions.length,
    calledSymbols,
    targetCalls,
    usesMocks,
    usesSnapshots,
    nondeterminism,
    suspicions,
    granularity: info.name === undefined ? 'suite' : 'test',
    ...(info.name === undefined
      ? { inexactName: 'dynamic_title' as const }
      : inexact === undefined
        ? {}
        : { inexactName: inexact }),
    ...(conditional ? { conditional: true as const } : {}),
    ...(tableTitles.length > 0
      ? { tableTitles: tableTitles.map((entry) => (entry < 0 ? -entry - 1 : entry)) }
      : {}),
    ...(tableTitles.some((entry) => entry < 0)
      ? { templateTableTitles: tableTitles.filter((entry) => entry < 0).map((entry) => -entry - 1) }
      : {}),
    ...(optionsUnknown ? { optionsUnknown: true as const } : {}),
    ...(emptyTable ? { emptyTable: true as const } : {}),
  };
}

function resolveProjectCall(
  node: Invocation,
  checker: ts.TypeChecker,
  projectSet: Set<string>,
  root: string,
): string | undefined {
  return projectSymbolId(aliasTarget(calleeOf(node), checker), checker, projectSet, root);
}

/** The symbol an expression names, through `const local = projectFunction` aliases of the test file. */
function aliasTarget(expression: ts.Expression, checker: ts.TypeChecker): ts.Symbol | undefined {
  let symbol = checker.getSymbolAtLocation(skipParens(expression));

  for (let depth = 0; symbol && depth < 5; depth++) {
    const declaration = symbol.valueDeclaration;

    if (
      !declaration ||
      !ts.isVariableDeclaration(declaration) ||
      !ts.isVariableDeclarationList(declaration.parent) ||
      !(declaration.parent.flags & ts.NodeFlags.Const) ||
      !declaration.initializer
    )
      break;
    const initializer = skipParens(declaration.initializer);

    if (!ts.isIdentifier(initializer) && !ts.isPropertyAccessExpression(initializer)) break;
    symbol = checker.getSymbolAtLocation(initializer);
  }

  return symbol;
}

/**
 * Project functions an invocation is given as values (`[1, 2].map(double)`, `run(object, compare)`): the code it
 * calls runs them, so their results are part of its result.
 */
function passedProjectFunctions(node: Invocation, ctx: Ctx, projectReceives: boolean): string[] {
  const found: string[] = [];

  // `expect(fn)` compares the function as a value; it does not run it.
  if (ts.isCallExpression(node) && isAssertionChainCall(node)) return found;

  // A function given directly, or, to project code whose body shows it calls what it gets, as a value in an
  // object or array literal (`run({ cb: double })`). A built-in such as `Object.assign` may only store those.
  const given = (argument: ts.Expression): ts.Expression[] => {
    const value = skipParens(argument);

    if (!projectReceives) return [value];

    if (ts.isObjectLiteralExpression(value))
      return value.properties.flatMap((p) =>
        ts.isPropertyAssignment(p)
          ? given(p.initializer)
          : ts.isShorthandPropertyAssignment(p)
            ? [p.name]
            : [],
      );

    if (ts.isArrayLiteralExpression(value)) return value.elements.flatMap(given);

    return [value];
  };

  // `<button onClick={handleClick}>` registers the handler; it runs only when an event fires.
  const registered = new Set<ts.Node>();

  if (isJsxInvocation(node) && !projectReceives && helperBody(node, ctx) === undefined)
    for (const attribute of node.attributes.properties)
      if (
        ts.isJsxAttribute(attribute) &&
        ts.isIdentifier(attribute.name) &&
        /^on[A-Z]/.test(attribute.name.text) &&
        attribute.initializer &&
        ts.isJsxExpression(attribute.initializer) &&
        attribute.initializer.expression &&
        !firesEvents(eventScope(node))
      )
        registered.add(skipParens(attribute.initializer.expression));

  for (const [index, argument] of argumentsOf(node).entries())
    for (const value of given(argument)) {
      if (registered.has(value)) continue;

      if (!ts.isIdentifier(value) && !ts.isPropertyAccessExpression(value)) continue;

      if (ctx.checker.getTypeAtLocation(value).getCallSignatures().length === 0) continue;

      if (projectReceives && !mayCallArgument(node, index, ctx.checker)) continue;
      const id = projectSymbolId(aliasTarget(value, ctx.checker), ctx.checker, ctx.projectSet, ctx.root);

      if (id) found.push(id);
    }

  return found;
}

/**
 * Whether the function a call makes (Node's `mock.fn(original)`) is in effect: used in any way other than reading or
 * configuring its `.mock` (called, passed on, stored in an object, assigned, returned, through `call`/`apply`/`bind`),
 * directly or through the constant it is stored in. Only a wrapper made and configured but never used leaves direct
 * calls of the original alone.
 */
function wrapperUsed(made: ts.CallExpression, checker: ts.TypeChecker): boolean {
  const configuresOnly = (node: ts.Node): boolean => {
    let current = node;

    while (ts.isParenthesizedExpression(current.parent)) current = current.parent;
    const parent = current.parent;

    if (ts.isExpressionStatement(parent)) return true;

    return (
      (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
      parent.expression === current &&
      runner.mockController !== undefined &&
      memberName(parent) === runner.mockController
    );
  };
  let current: ts.Node = made;

  while (ts.isParenthesizedExpression(current.parent)) current = current.parent;
  const holder = current.parent;

  if (ts.isVariableDeclaration(holder) && holder.initializer === current) {
    if (!ts.isIdentifier(holder.name)) return true;
    const symbol = checker.getSymbolAtLocation(holder.name);

    return descendants(made.getSourceFile()).some(
      (node) =>
        ts.isIdentifier(node) &&
        node !== holder.name &&
        checker.getSymbolAtLocation(node) === symbol &&
        !configuresOnly(node),
    );
  }

  return !configuresOnly(made);
}

/**
 * Whether a call makes a mock of its first argument that runs a replacement instead (Node's `mock.fn(original,
 * implementation)`); `vi.fn(impl)` and `jest.fn(impl)` take only the implementation.
 */
function replacedByMock(node: Invocation, checker: ts.TypeChecker): boolean {
  return (
    runner.mockController !== undefined &&
    ts.isCallExpression(node) &&
    node.arguments.length >= 2 &&
    mockCall(node, checker) === 'create' &&
    suppliesImplementation(node.arguments[1] as ts.Expression, checker)
  );
}

/**
 * Whether the function an invocation runs may change its `index`-th argument: its body writes a property of that
 * parameter, calls a method on it, passes it on or aliases it. Unknown when the body is not visible (a method, a
 * declaration file), which counts as "may".
 */
function mayChangeArgument(node: Invocation, index: number, checker: ts.TypeChecker): boolean {
  // Rendering reads props; a component that changes what it is given is not assumed.
  if (isJsxInvocation(node)) return false;
  const symbol = aliasTarget(calleeOf(node), checker);
  const resolved = symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  const fn = (resolved?.declarations ?? [])
    .map((d) => (ts.isVariableDeclaration(d) && d.initializer ? skipParens(d.initializer) : d))
    .find(
      (d): d is ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression | ts.MethodDeclaration =>
        isFunctionLike(d) && d.body !== undefined,
    );

  if (!fn?.body || ts.isTaggedTemplateExpression(node)) return true;
  const parameter = fn.parameters[index];

  if (!parameter) return fn.parameters.some((p) => p.dotDotDotToken !== undefined);

  if (parameter.dotDotDotToken || !ts.isIdentifier(parameter.name)) return true;
  const target = checker.getSymbolAtLocation(parameter.name);

  return descendants(fn.body).some((item) => {
    if (!ts.isIdentifier(item) || checker.getSymbolAtLocation(item) !== target) return false;
    let use: ts.Node = item;

    while (
      ts.isParenthesizedExpression(use.parent) ||
      ts.isNonNullExpression(use.parent) ||
      ts.isAsExpression(use.parent)
    )
      use = use.parent;
    const parent = use.parent;

    // Read-only uses: a property read, a comparison, `typeof`, a condition. Anything else may change it.
    if (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) {
      let access: ts.Node = parent;

      while (ts.isPropertyAccessExpression(access.parent) || ts.isElementAccessExpression(access.parent))
        access = access.parent;
      const outer = access.parent;

      return (
        (ts.isCallExpression(outer) && outer.expression === access) ||
        ts.isDeleteExpression(outer) ||
        ((ts.isPrefixUnaryExpression(outer) || ts.isPostfixUnaryExpression(outer)) &&
          (outer.operator === ts.SyntaxKind.PlusPlusToken ||
            outer.operator === ts.SyntaxKind.MinusMinusToken)) ||
        (ts.isBinaryExpression(outer) &&
          outer.left === access &&
          outer.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          outer.operatorToken.kind <= ts.SyntaxKind.LastAssignment)
      );
    }

    if (
      ts.isBinaryExpression(parent) &&
      parent.operatorToken.kind >= ts.SyntaxKind.FirstBinaryOperator &&
      parent.operatorToken.kind <= ts.SyntaxKind.LastBinaryOperator &&
      !(
        parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      )
    )
      return false;

    if (ts.isTypeOfExpression(parent) || ts.isIfStatement(parent) || ts.isPrefixUnaryExpression(parent))
      return false;

    if (ts.isConditionalExpression(parent) && parent.condition === use) return false;

    return true;
  });
}

/** Methods that keep a value in a collection without calling it. */
const STORING_METHODS = new Set(['push', 'unshift', 'set', 'add', 'splice', 'concat']);

/**
 * Whether the function an invocation runs may call its `index`-th argument: its body calls that parameter, or
 * passes it to a call other than one that only stores it. Unknown bodies count as "may".
 */
function mayCallArgument(node: Invocation, index: number, checker: ts.TypeChecker): boolean {
  // Props are not positional parameters: whether the component calls one is not known here.
  if (isJsxInvocation(node)) return true;
  const symbol = aliasTarget(calleeOf(node), checker);
  const resolved = symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  const fn = (resolved?.declarations ?? [])
    .map((d) => (ts.isVariableDeclaration(d) && d.initializer ? skipParens(d.initializer) : d))
    .find(
      (d): d is ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression | ts.MethodDeclaration =>
        isFunctionLike(d) && d.body !== undefined,
    );

  if (!fn?.body) return true;
  const parameter = fn.parameters[index];

  if (!parameter || parameter.dotDotDotToken || !ts.isIdentifier(parameter.name)) return true;
  const target = checker.getSymbolAtLocation(parameter.name);

  return descendants(fn.body).some((item) => {
    if (!ts.isIdentifier(item) || checker.getSymbolAtLocation(item) !== target) return false;
    let use: ts.Node = item;

    while (
      ts.isParenthesizedExpression(use.parent) ||
      ts.isNonNullExpression(use.parent) ||
      ts.isAsExpression(use.parent)
    )
      use = use.parent;
    const parent = use.parent;

    // `cb(...)`, `cb?.(...)`, and a call through a member: `cb.call(...)`, `cb.apply(...)`, `options.cb()`.
    if (ts.isCallExpression(parent) && parent.expression === use) return true;

    if (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) {
      let access: ts.Node = parent;

      while (ts.isPropertyAccessExpression(access.parent) || ts.isElementAccessExpression(access.parent))
        access = access.parent;

      return ts.isCallExpression(access.parent) && access.parent.expression === access;
    }

    if (
      (ts.isCallExpression(parent) || ts.isNewExpression(parent)) &&
      parent.arguments?.includes(use as ts.Expression)
    ) {
      const callee = skipParens(parent.expression);

      return !(ts.isPropertyAccessExpression(callee) && STORING_METHODS.has(callee.name.text));
    }

    return false;
  });
}

/** A local that holds an object (or a value of unknown type), which a function it is passed to can change. */
function passedByReference(identifier: ts.Identifier, checker: ts.TypeChecker): boolean {
  const type = checker.getTypeAtLocation(identifier);
  const primitive =
    ts.TypeFlags.StringLike |
    ts.TypeFlags.NumberLike |
    ts.TypeFlags.BooleanLike |
    ts.TypeFlags.BigIntLike |
    ts.TypeFlags.ESSymbolLike |
    ts.TypeFlags.Null |
    ts.TypeFlags.Undefined |
    ts.TypeFlags.Void;

  if (type.flags & primitive) return false;

  if (type.getCallSignatures().length === 0) return true;
  // A function written in the test is followed by what it writes. Any other callable value, such as `vi.fn()`,
  // records how project code called it, which is an output of that call.
  const declaration = checker.getSymbolAtLocation(identifier)?.valueDeclaration;

  return Boolean(
    declaration &&
      ts.isVariableDeclaration(declaration) &&
      declaration.initializer &&
      !isFunctionLike(skipParens(declaration.initializer)),
  );
}

/**
 * Local files a source file reaches through static imports, re-exports and literal `import()`, transitively. Declaration files and dependencies under node_modules are not followed: a workspace package
 * imported through its built `.d.ts` runs its build output, which changing the source does not affect.
 */
function localDependencies(start: ts.SourceFile, checker: ts.TypeChecker, root: string): string[] {
  return loadedFiles(start, checker, root)
    .map((source) => toPosixRelative(root, source.fileName))
    .sort();
}

/** What a module loads when it runs: local modules, and whether it loads a package or something not followed. */
interface RuntimeImports {
  locals: ts.SourceFile[];
  /** It loads a package that is neither a Node.js builtin nor the test runner's. */
  external: boolean;
  /**
   * It loads a local module that does not resolve, or loads or reaches code by a name computed at run time
   * (`import(name)`, `require(name)`, `eval`, `Function`, `globalThis[key]`, `globalThis.it`).
   */
  unknown: boolean;
  /**
   * It re-exports the runner's API (`export { test } from 'node:test'`, `export * from 'vitest'`): it registers nothing
   * itself, but a module importing from it may register tests under names it hands out, so it is open to them.
   */
  handsOutRunner: boolean;
}

const BUILTINS = new Set(builtinModules);
/**
 * Builtins that neither run source text nor load modules in this process, so loading and calling them registers no
 * test unseen. `module` is followed apart (see `requiresCreated`). `child_process` runs code only in another process,
 * which reaches this one through files and messages, as `fs` does. Every other builtin, `vm`, `inspector`, `repl`,
 * `worker_threads`, `cluster`, `wasi`, `test`, `sqlite` and `v8` among them, is not followed.
 */
const INERT_BUILTINS = new Set([
  'assert',
  'assert/strict',
  'async_hooks',
  'buffer',
  'child_process',
  'console',
  'constants',
  'crypto',
  'diagnostics_channel',
  'dns',
  'dns/promises',
  'events',
  'fs',
  'fs/promises',
  'http',
  'http2',
  'https',
  'module',
  'net',
  'os',
  'path',
  'path/posix',
  'path/win32',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'readline/promises',
  'stream',
  'stream/consumers',
  'stream/promises',
  'stream/web',
  'string_decoder',
  'timers',
  'timers/promises',
  'tls',
  'tty',
  'url',
  'util',
  'util/types',
  'zlib',
]);
const GLOBAL_OBJECTS = new Set(['globalThis', 'global', 'window', 'self']);

/**
 * Whether local modules are safe to load next to a test file, and whether a test file may call a local function at
 * collection time, cached for one inventory. Tests are registered only by calling the runner's API, which
 * `registersTests` sees, or by code static analysis does not see: a package, or code reached by a computed name.
 * - A module's own verdict: `registers` when it calls the runner's registration API; `open` when it reaches code
 *   not followed (`unknown`), or loads a package and runs anything but declarations and the runner's API at its top
 *   level (it may call into that package when it loads); `safe` otherwise, whatever else its top level does.
 * - A local function may be called at collection time when its module and every module that loads in turn load no
 *   package and reach nothing not followed: then nothing it calls can register tests unseen.
 */
function moduleSafety(
  root: string,
  checker: ts.TypeChecker,
  resolve: (name: string, from: string) => ts.SourceFile | undefined,
) {
  const importsOf = new Map<ts.SourceFile, RuntimeImports>();
  const verdicts = new Map<ts.SourceFile, 'registers' | 'open' | 'safe'>();
  const pure = new Map<ts.SourceFile, boolean>();
  const local = (target: ts.SourceFile) => {
    const relative = path.relative(root, path.resolve(target.fileName));

    return (
      !target.isDeclarationFile &&
      !relative.startsWith('..') &&
      !path.isAbsolute(relative) &&
      !relative.split(path.sep).includes('node_modules')
    );
  };
  const imports = (source: ts.SourceFile): RuntimeImports => {
    const cached = importsOf.get(source);

    if (cached) return cached;
    const found: RuntimeImports = { locals: [], external: false, unknown: false, handsOutRunner: false };
    const add = (name: string) => {
      const target = resolve(name, source.fileName);
      const bare = name.startsWith('node:') ? name.slice('node:'.length) : name;
      const builtin =
        name.startsWith('node:') || BUILTINS.has(name) || BUILTINS.has(name.split('/')[0] ?? '');

      if (target && local(target)) {
        if (!found.locals.includes(target)) found.locals.push(target);
      } else if (
        /\.json$/i.test(name) &&
        name.startsWith('.') &&
        ts.sys.fileExists(path.resolve(path.dirname(source.fileName), name))
      )
        // Local JSON data loads no code.
        return;
      else if (name.startsWith('.') || path.isAbsolute(name)) found.unknown = true;
      // The runner's own module, also when it is a builtin (`node:test`).
      else if (runner.modules.has(name)) return;
      // A builtin that may run source text or load modules (`node:vm`, `node:inspector`'s `Runtime.evaluate`,
      // `node:repl`, `node:worker_threads`, …) reaches code that is not followed; only those known not to are let
      // through (see `INERT_BUILTINS`).
      else if (builtin) {
        if (!INERT_BUILTINS.has(bare)) found.unknown = true;
      } else if (!runner.modules.has(name)) found.external = true;
    };

    /**
     * A module loaded by `require`, `import()` or `import x = require()`: the runner's own, obtained this way, hands
     * out its registration API as a value the inventory does not follow.
     */
    const loadedAtRunTime = (name: string) => {
      if (runner.modules.has(name)) found.unknown = true;
      else add(name);
    };

    for (const node of descendants(source)) {
      if (ts.isImportDeclaration(node)) {
        const clause = node.importClause;
        // Only `import type` is always erased: `import { type X }` is kept as `import {}` under the
        // `verbatimModuleSyntax` of whichever tsconfig the runner applies to the file.
        const erased = clause?.isTypeOnly ?? false;

        if (!erased && ts.isStringLiteralLike(node.moduleSpecifier)) add(node.moduleSpecifier.text);
      } else if (ts.isExportDeclaration(node)) {
        if (node.moduleSpecifier && !node.isTypeOnly && ts.isStringLiteralLike(node.moduleSpecifier)) {
          // A barrel of the runner (`export * from 'vitest'`) hands its registration API out under other names.
          // It registers nothing itself, but code that imports from it may: an open module for its importers.
          if (runner.modules.has(node.moduleSpecifier.text)) found.handsOutRunner = true;
          add(node.moduleSpecifier.text);
        }
      } else if (ts.isImportEqualsDeclaration(node)) {
        if (ts.isExternalModuleReference(node.moduleReference)) {
          const expression = node.moduleReference.expression;

          if (ts.isStringLiteralLike(expression)) loadedAtRunTime(expression.text);
          else found.unknown = true;
        }
      } else if (ts.isCallExpression(node)) {
        const callee = skipParens(node.expression);
        const argument = node.arguments[0];

        if (
          node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(callee) && callee.text === 'require') ||
          getsBuiltinModule(callee)
        ) {
          // `process.getBuiltinModule('node:vm')` loads a module at run time as `require` does. A top-level
          // `const { test } = require('node:test')` binds the runner's API as an import does.
          if (staticRunnerRequireCall(node)) add((argument as ts.StringLiteralLike).text);
          else if (argument && ts.isStringLiteralLike(argument)) loadedAtRunTime(argument.text);
          else found.unknown = true;
        } else if (
          (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) &&
          MODULE_LOADERS.has(memberName(callee) ?? '') &&
          runner.mockObjects.has(runnerExport(skipParens(callee.expression))?.name ?? '')
        ) {
          // A module a mock loads (`jest.requireActual('./x')`) runs too; the runner's own, so obtained, hands out
          // its registration API as a value.
          const named =
            argument &&
            ts.isCallExpression(argument) &&
            argument.expression.kind === ts.SyntaxKind.ImportKeyword
              ? argument.arguments[0]
              : argument;

          if (named && ts.isStringLiteralLike(named)) loadedAtRunTime(named.text);
          else found.unknown = true;
        } else if (ts.isIdentifier(callee) && (callee.text === 'eval' || callee.text === 'Function'))
          found.unknown = true;
        else if (
          (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) &&
          memberName(callee) === 'spyOn' &&
          spiesOnRunner(node)
        )
          found.unknown = true;
        else if (
          (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) &&
          memberName(callee) === 'stubGlobal' &&
          (!argument ||
            !ts.isStringLiteralLike(argument) ||
            runner.tests.has(argument.text) ||
            runner.suites.has(argument.text) ||
            runner.hooks.has(argument.text) ||
            runner.expect.has(argument.text) ||
            runner.mockObjects.has(argument.text) ||
            GLOBAL_OBJECTS.has(argument.text))
        )
          // `vi.stubGlobal('it', fn)` replaces the runner's API with what the inventory does not follow.
          found.unknown = true;
      } else if (ts.isNewExpression(node)) {
        if (ts.isIdentifier(node.expression) && node.expression.text === 'Function') found.unknown = true;
      } else if (
        ts.isBindingElement(node) &&
        nameText(node.propertyName ?? node.name) === 'getBuiltinModule'
      ) {
        // `const { getBuiltinModule } = process`.
        found.unknown = true;
      } else if (ts.isElementAccessExpression(node) || ts.isPropertyAccessExpression(node)) {
        const object = skipParens(node.expression);

        // `process.getBuiltinModule` other than called (`const load = process.getBuiltinModule`) loads what it is
        // later given, which is not followed.
        if (memberName(node) === 'getBuiltinModule' && !calledDirectly(node)) found.unknown = true;

        if (ts.isIdentifier(object) && GLOBAL_OBJECTS.has(object.text)) {
          const name = memberName(node);

          if (
            name === undefined ||
            name === 'eval' ||
            name === 'Function' ||
            runner.tests.has(name) ||
            runner.suites.has(name) ||
            runner.hooks.has(name) ||
            runner.expect.has(name) ||
            runner.mockObjects.has(name)
          )
            found.unknown = true;
        }
      }
    }
    const previousStrict = strictRunnerNames;
    strictRunnerNames = true;

    try {
      if (
        escapesRunner(source) ||
        requireEscapes(source, declaredAnyhow) ||
        processEscapes(source, declaredAnyhow) ||
        evaluatesCode(source)
      )
        found.unknown = true;
    } finally {
      strictRunnerNames = previousStrict;
    }
    requiresCreated(source, loadedAtRunTime, () => {
      found.unknown = true;
    });
    importsOf.set(source, found);

    return found;
  };
  /**
   * Whether a module uses the runner's registration API (`it`, `test`, `describe`, hooks) or a global object as a
   * value other than by calling it the way the inventory reads (`const register = it`, `[it][0]`, `fn(it)`,
   * `export { it }`, `const { it: t } = vitest`, `const g = globalThis`): what it then calls is not seen.
   */
  const escapesRunner = (source: ts.SourceFile): boolean => {
    const registering = (name: string) =>
      runner.tests.has(name) || runner.suites.has(name) || runner.hooks.has(name);
    /** Whether `node` starts the callee of a registration or hook call the inventory reads. */
    const readCallee = (node: ts.Expression): boolean => {
      let current: ts.Node = node;

      for (;;) {
        const parent: ts.Node = current.parent;

        if (ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent)) current = parent;
        else if (ts.isPropertyAccessExpression(parent) && parent.expression === current) current = parent;
        else if (ts.isTaggedTemplateExpression(parent) && parent.tag === current) current = parent;
        else if (ts.isCallExpression(parent) && parent.expression === current) {
          if (
            testRegistration(parent) !== undefined ||
            describeRegistration(parent) !== undefined ||
            runner.hooks.has(runnerExport(skipParens(parent.expression))?.name ?? '')
          )
            return true;
          // A factory call (`it.each(rows)`) whose result is called in turn.
          current = parent;
        } else return false;
      }
    };
    const inType = (node: ts.Node): boolean => {
      for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
        if (ts.isTypeNode(current) || ts.isTypeQueryNode(current)) return true;

        if (ts.isStatement(current) || ts.isSourceFile(current)) return false;
      }

      return false;
    };

    for (const node of descendants(source)) {
      if (!ts.isIdentifier(node) || inType(node)) continue;
      const parent = node.parent;

      // Declarations and names that are not references.
      if (
        ts.isImportSpecifier(parent) ||
        ts.isImportClause(parent) ||
        ts.isNamespaceImport(parent) ||
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        ((ts.isVariableDeclaration(parent) ||
          ts.isParameter(parent) ||
          ts.isFunctionDeclaration(parent) ||
          ts.isFunctionExpression(parent) ||
          ts.isClassDeclaration(parent) ||
          ts.isMethodDeclaration(parent) ||
          ts.isPropertyDeclaration(parent) ||
          ts.isBindingElement(parent)) &&
          parent.name === node) ||
        (ts.isBindingElement(parent) && parent.propertyName === node) ||
        (ts.isExportSpecifier(parent) && parent.parent.parent.moduleSpecifier !== undefined)
      )
        continue;

      if (GLOBAL_OBJECTS.has(node.text)) {
        // A global object only as the object of a member access the check above reads, or under `typeof`.
        const usedDirectly =
          ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
            parent.expression === node) ||
          ts.isTypeOfExpression(parent);

        if (!usedDirectly && !declaredLocally(node)) return true;
        continue;
      }
      const resolved = runnerName(node);

      if (resolved === NAMESPACE) {
        // A namespace of the runner only as `vitest.member`, and a registration member only as a read callee.
        if (!(ts.isPropertyAccessExpression(parent) && parent.expression === node)) return true;

        if (registering(parent.name.text) && !readCallee(parent)) return true;
        continue;
      }

      if (registering(resolved) && !declaredLocally(node) && !readCallee(node)) return true;
    }

    return false;
  };
  /**
   * Whether a module can run source text: `eval` or `Function` used in any way (`const execute = eval`,
   * `(0, eval)(…)`, `Reflect.apply(eval, …)`) other than passed to a type check (`expect.any(Function)`,
   * `toBeInstanceOf(Function)`), or the constructor of a function reached by a member (`(() => {}).constructor`,
   * `Function.prototype.constructor`). A name the file declares itself is its own.
   */
  const evaluatesCode = (source: ts.SourceFile): boolean =>
    descendants(source).some((node) => {
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        const member = memberName(node);

        // Any constructor reached by a member (`[].constructor.constructor`), any prototype
        // (`Object.getPrototypeOf(fn).constructor`, `x.__proto__`), and members of an asymmetric matcher.
        if (member === 'constructor' || member === '__proto__') {
          // Compared (`cause.constructor === Error`), it runs nothing; used in any other way, it may be called.
          const parent = node.parent;
          const compared =
            ts.isBinaryExpression(parent) &&
            [
              ts.SyntaxKind.EqualsEqualsEqualsToken,
              ts.SyntaxKind.ExclamationEqualsEqualsToken,
              ts.SyntaxKind.EqualsEqualsToken,
              ts.SyntaxKind.ExclamationEqualsToken,
              ts.SyntaxKind.InstanceOfKeyword,
            ].includes(parent.operatorToken.kind);

          return !compared;
        }

        if (member === 'setPrototypeOf') return true;

        // A prototype obtained and then used through a member (`Object.getPrototypeOf(fn).constructor(…)`) or
        // called; compared or passed on to `getPrototypeOf` again, it runs nothing.
        if (member === 'getPrototypeOf') {
          const call = node.parent;

          if (!ts.isCallExpression(call) || call.expression !== node) return true;
          const use = call.parent;

          return (
            ((ts.isPropertyAccessExpression(use) || ts.isElementAccessExpression(use)) &&
              use.expression === call) ||
            (ts.isCallExpression(use) && use.expression === call)
          );
        }
        const object = skipParens(node.expression);

        if (ts.isCallExpression(object)) {
          const callee = skipParens(object.expression);

          if (
            (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) &&
            FRESH_VALUES.has(memberName(callee) ?? '')
          )
            return true;
        }

        // A member read through a key computed at run time (`obj[key]`) may be anything, `constructor` included:
        // unless every key it may have is written as a literal (see `literalKeys`), its value may only go where it
        // cannot be called (see `harmlessUse`).
        if (member !== undefined || !ts.isElementAccessExpression(node)) return false;

        return (
          !literalKeys(node.argumentExpression, new Set()) &&
          !numericKey(node.argumentExpression, new Set()) &&
          !harmlessUse(node)
        );
      }

      // A computed key in a destructuring pattern (`const { [k]: g } = f`) reads the same way.
      if (
        ts.isBindingElement(node) &&
        node.propertyName &&
        ts.isComputedPropertyName(node.propertyName) &&
        !literalKeys(node.propertyName.expression, new Set())
      )
        return true;

      if (!ts.isIdentifier(node) || (node.text !== 'eval' && node.text !== 'Function')) return false;
      const parent = node.parent;

      // `typeof eval`, in a type or as a value, reads nothing.
      if (ts.isTypeQueryNode(parent) || ts.isTypeOfExpression(parent)) return false;

      // Names that are not references.
      if (
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        ((ts.isVariableDeclaration(parent) ||
          ts.isParameter(parent) ||
          ts.isFunctionDeclaration(parent) ||
          ts.isBindingElement(parent) ||
          ts.isMethodDeclaration(parent) ||
          ts.isPropertyDeclaration(parent)) &&
          parent.name === node) ||
        ts.isTypeReferenceNode(parent) ||
        ts.isExpressionWithTypeArguments(parent) ||
        declaredLocally(node)
      )
        return false;

      // A type check takes the constructor without calling it.
      if (
        node.text === 'Function' &&
        ts.isCallExpression(parent) &&
        parent.arguments.includes(node) &&
        ['any', 'toBeInstanceOf'].includes(
          ts.isPropertyAccessExpression(skipParens(parent.expression))
            ? (skipParens(parent.expression) as ts.PropertyAccessExpression).name.text
            : '',
        )
      )
        return false;

      return true;
    });
  /**
   * Whether a computed key's every possible value is written in the source as a string literal naming an ordinary
   * method: the literal itself, a branch of `?:` between such keys, or a `const` initialised with one, with no type
   * assertion on the way. A type alone (an annotation, `as`, a parameter, a `let`) can say anything.
   */
  const literalKeys = (node: ts.Expression, seen: Set<ts.Node>): boolean => {
    const key = ts.isParenthesizedExpression(node) ? skipParens(node) : node;

    if (ts.isStringLiteralLike(key))
      return !['constructor', '__proto__', 'prototype', 'call', 'apply', 'bind'].includes(key.text);

    if (ts.isConditionalExpression(key))
      return literalKeys(key.whenTrue, seen) && literalKeys(key.whenFalse, seen);

    if (!ts.isIdentifier(key)) return false;
    let symbol = checker.getSymbolAtLocation(key);

    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const declarations = symbol?.declarations ?? [];
    const declaration = declarations[0];

    if (
      declarations.length !== 1 ||
      !declaration ||
      !ts.isVariableDeclaration(declaration) ||
      !ts.isIdentifier(declaration.name) ||
      (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) === 0 ||
      !declaration.initializer ||
      seen.has(declaration)
    )
      return false;
    seen.add(declaration);

    return literalKeys(declaration.initializer, seen);
  };
  /**
   * Whether a key is a number by how it is computed, whatever types say: a numeric literal, arithmetic that always
   * yields a number (`-`, `*`, `/`, `%`, `**`, bitwise operators, unary `-`, `+`, `~`, `++`, `--`), a `const`
   * initialised with such a key, or a loop counter (`for (let i = 0; …; i++)`) only ever changed that way. A number
   * names an index, never a method such as `constructor`.
   */
  const numericKey = (node: ts.Expression, seen: Set<ts.Node>): boolean => {
    const key = skipParens(node);

    if (ts.isNumericLiteral(key)) return true;

    if (ts.isPrefixUnaryExpression(key))
      return (
        [ts.SyntaxKind.MinusToken, ts.SyntaxKind.PlusToken, ts.SyntaxKind.TildeToken].includes(
          key.operator,
        ) ||
        ((key.operator === ts.SyntaxKind.PlusPlusToken || key.operator === ts.SyntaxKind.MinusMinusToken) &&
          numericKey(key.operand, seen))
      );

    if (ts.isPostfixUnaryExpression(key)) return numericKey(key.operand, seen);

    if (ts.isBinaryExpression(key) && key.operatorToken.kind === ts.SyntaxKind.PlusToken)
      return numericKey(key.left, seen) && numericKey(key.right, seen);

    if (ts.isConditionalExpression(key))
      return numericKey(key.whenTrue, seen) && numericKey(key.whenFalse, seen);

    if (ts.isBinaryExpression(key))
      return [
        ts.SyntaxKind.MinusToken,
        ts.SyntaxKind.AsteriskToken,
        ts.SyntaxKind.SlashToken,
        ts.SyntaxKind.PercentToken,
        ts.SyntaxKind.AsteriskAsteriskToken,
        ts.SyntaxKind.AmpersandToken,
        ts.SyntaxKind.BarToken,
        ts.SyntaxKind.CaretToken,
        ts.SyntaxKind.LessThanLessThanToken,
        ts.SyntaxKind.GreaterThanGreaterThanToken,
        ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken,
      ].includes(key.operatorToken.kind);

    if (!ts.isIdentifier(key)) return false;
    const symbol = checker.getSymbolAtLocation(key);
    const declarations = symbol?.declarations ?? [];
    const declaration = declarations[0];

    if (
      declarations.length !== 1 ||
      !declaration ||
      !ts.isVariableDeclaration(declaration) ||
      !ts.isIdentifier(declaration.name) ||
      !declaration.initializer ||
      seen.has(declaration)
    )
      return false;
    seen.add(declaration);

    if (!numericKey(declaration.initializer, seen)) return false;

    if ((ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0) return true;
    // A `let`: every change of it keeps it a number (`i++`, `i += 1`), and it is changed nowhere else.
    const scope = declaration.getSourceFile();

    return descendants(scope).every((use) => {
      if (!ts.isIdentifier(use) || use === declaration.name || checker.getSymbolAtLocation(use) !== symbol)
        return true;
      const parent = use.parent;

      if (
        (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) &&
        (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken)
      )
        return true;

      if (ts.isBinaryExpression(parent) && parent.left === use) {
        const operator = parent.operatorToken.kind;

        if (operator === ts.SyntaxKind.EqualsToken) return numericKey(parent.right, seen);

        return (
          operator >= ts.SyntaxKind.FirstCompoundAssignment &&
          operator <= ts.SyntaxKind.LastCompoundAssignment &&
          (operator !== ts.SyntaxKind.PlusEqualsToken || numericKey(parent.right, seen))
        );
      }

      // Read only.
      return !(ts.isBinaryExpression(parent) && parent.left === use);
    });
  };
  /**
   * Whether a value read through a computed key is only used where it cannot be called: compared, tested,
   * counted, interpolated, assigned to (`cache[key] = value`), or read further (`obj[key].length`) with the result
   * used so. Anywhere else (called, passed, returned, held in a name, wrapped in `as` or `!` and then any of those) it
   * may be called.
   */
  const harmlessUse = (node: ts.Expression, seen: Set<ts.Node> = new Set()): boolean => {
    let current: ts.Node = node;

    while (
      ts.isParenthesizedExpression(current.parent) ||
      ts.isAsExpression(current.parent) ||
      ts.isSatisfiesExpression(current.parent) ||
      ts.isNonNullExpression(current.parent) ||
      ts.isTypeAssertionExpression(current.parent)
    )
      current = current.parent;
    const parent = current.parent;

    if (ts.isBinaryExpression(parent)) {
      const operator = parent.operatorToken.kind;

      // The target of an assignment is written, not read.
      if (operator === ts.SyntaxKind.EqualsToken) return parent.left === current;

      return [
        ts.SyntaxKind.EqualsEqualsEqualsToken,
        ts.SyntaxKind.ExclamationEqualsEqualsToken,
        ts.SyntaxKind.EqualsEqualsToken,
        ts.SyntaxKind.ExclamationEqualsToken,
        ts.SyntaxKind.LessThanToken,
        ts.SyntaxKind.LessThanEqualsToken,
        ts.SyntaxKind.GreaterThanToken,
        ts.SyntaxKind.GreaterThanEqualsToken,
        ts.SyntaxKind.InstanceOfKeyword,
        ts.SyntaxKind.InKeyword,
        ts.SyntaxKind.MinusToken,
        ts.SyntaxKind.AsteriskToken,
        ts.SyntaxKind.SlashToken,
        ts.SyntaxKind.PercentToken,
        ts.SyntaxKind.AsteriskAsteriskToken,
        ts.SyntaxKind.PlusToken,
      ].includes(operator);
    }

    if (
      ts.isPrefixUnaryExpression(parent) ||
      ts.isPostfixUnaryExpression(parent) ||
      ts.isTypeOfExpression(parent) ||
      ts.isVoidExpression(parent) ||
      ts.isDeleteExpression(parent) ||
      ts.isTemplateSpan(parent)
    )
      return true;

    if (
      (ts.isIfStatement(parent) || ts.isWhileStatement(parent) || ts.isDoStatement(parent)) &&
      parent.expression === current
    )
      return true;

    if (ts.isConditionalExpression(parent) && parent.condition === current) return true;

    if (ts.isExpressionStatement(parent)) return true;

    // Converted to a primitive (`BigInt(sections[i])`): the value is not called.
    if (
      ts.isCallExpression(parent) &&
      parent.arguments.includes(current as ts.Expression) &&
      ts.isIdentifier(skipParens(parent.expression)) &&
      COERCIONS.has((skipParens(parent.expression) as ts.Identifier).text) &&
      !declaredLocally(skipParens(parent.expression) as ts.Identifier)
    )
      return true;

    if (ts.isPropertyAccessExpression(parent) && parent.expression === current) {
      const name = parent.name.text;

      // A method of the value called by its name (`node.padStart(4, '0')`): only `call`, `apply`, `bind` run the
      // value itself, and `constructor`, `eval` or a registration name reach code that runs source or registers.
      if (ts.isCallExpression(parent.parent) && parent.parent.expression === parent)
        return !UNSAFE_METHODS.has(name) && !registeringName(name);

      // A further read: its result is judged the same way.
      return !UNSAFE_METHODS.has(name) && harmlessUse(parent, seen);
    }

    if (ts.isElementAccessExpression(parent) && parent.expression === current)
      return harmlessUse(parent, seen);

    // Held in a constant: every use of the constant is judged the same way.
    if (
      ts.isVariableDeclaration(parent) &&
      parent.initializer === current &&
      ts.isIdentifier(parent.name) &&
      (ts.getCombinedNodeFlags(parent) & ts.NodeFlags.Const) !== 0 &&
      !seen.has(parent)
    ) {
      seen.add(parent);
      const symbol = checker.getSymbolAtLocation(parent.name);

      return descendants(parent.getSourceFile()).every(
        (use) =>
          !ts.isIdentifier(use) ||
          use === parent.name ||
          checker.getSymbolAtLocation(use) !== symbol ||
          harmlessUse(use, seen),
      );
    }

    return false;
  };
  const registeringName = (name: string) =>
    runner.tests.has(name) || runner.suites.has(name) || runner.hooks.has(name);
  /** Whether a name is declared in its own file at all, imports included (an imported `module`). */
  const declaredAnyhow = (node: ts.Identifier): boolean =>
    checker
      .getSymbolAtLocation(node)
      ?.declarations?.some(
        (declaration) => declaration.getSourceFile() === node.getSourceFile() && !ambient(declaration),
      ) ?? false;
  /**
   * Whether a declaration only describes a value that exists elsewhere (`declare const it: any`, `declare global`,
   * a `.d.ts` file): it shadows nothing, the value is the global one.
   */
  const ambient = (declaration: ts.Node): boolean => {
    if (declaration.getSourceFile().isDeclarationFile) return true;

    for (let current: ts.Node | undefined = declaration; current; current = current.parent)
      if (
        (ts.isVariableDeclaration(current) ||
          ts.isVariableStatement(current) ||
          ts.isFunctionDeclaration(current) ||
          ts.isClassDeclaration(current) ||
          ts.isModuleDeclaration(current) ||
          ts.isEnumDeclaration(current)) &&
        (ts.getCombinedModifierFlags(current as ts.Declaration) & ts.ModifierFlags.Ambient) !== 0
      )
        return true;

    return false;
  };
  /** Whether a name is declared in its own file other than as an import (a variable named `test`, a parameter). */
  const declaredLocally = (node: ts.Identifier): boolean => {
    const symbol = checker.getSymbolAtLocation(node);

    return (
      symbol?.declarations?.some(
        (declaration) =>
          declaration.getSourceFile() === node.getSourceFile() &&
          !ambient(declaration) &&
          !ts.isImportSpecifier(declaration) &&
          !ts.isImportClause(declaration) &&
          !ts.isNamespaceImport(declaration) &&
          !ts.isExportSpecifier(declaration),
      ) ?? false
    );
  };
  /** The modules `roots` load when they run, themselves included, transitively. */
  const closure = (roots: readonly ts.SourceFile[]): ts.SourceFile[] => {
    const seen = new Set(roots);
    const queue = [...roots];

    for (let current = queue.shift(); current; current = queue.shift())
      for (const next of imports(current).locals)
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }

    return [...seen];
  };
  /** Whether no module the closure of `file` loads reaches a package or code not followed. */
  const reachesNothingUnseen = (file: ts.SourceFile): boolean => {
    let result = pure.get(file);

    if (result === undefined) {
      result = closure([file]).every(
        (loaded) => !imports(loaded).external && !imports(loaded).unknown && !imports(loaded).handsOutRunner,
      );
      pure.set(file, result);
    }

    return result;
  };
  const localCallee = (call: ts.CallExpression): boolean => {
    const callee = skipParens(call.expression);
    const target = ts.isIdentifier(callee)
      ? callee
      : ts.isPropertyAccessExpression(callee) &&
          ts.isIdentifier(skipParens(callee.expression)) &&
          ts.isIdentifier(callee.name)
        ? callee.name
        : undefined;

    return target !== undefined && functionValue(target, call.getSourceFile());
  };
  /**
   * Whether a name stands for a local function that cannot reach code static analysis does not see: declared in a
   * local module whose closure loads no package and reaches nothing not followed, and, outside `from`, in a module
   * that registers no tests. Uses no verdict, so it never recurses through `closedCollection`.
   */
  const functionValue = (target: ts.Identifier, from: ts.SourceFile = target.getSourceFile()): boolean => {
    let symbol = checker.getSymbolAtLocation(target);

    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];

    if (
      !declaration ||
      !(
        ts.isFunctionDeclaration(declaration) ||
        (ts.isVariableDeclaration(declaration) &&
          (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0 &&
          declaration.initializer !== undefined &&
          isFunction(skipParens(declaration.initializer)))
      )
    )
      return false;
    const file = declaration.getSourceFile();

    // A function registering tests in the test file itself is inventoried as `registered_in_function`.
    if (!local(file) || (file !== from && registersTests(file))) return false;

    return reachesNothingUnseen(file);
  };
  const verdict = (source: ts.SourceFile): 'registers' | 'open' | 'safe' => {
    let found = verdicts.get(source);

    if (found) return found;
    // Whatever a module's top level does is safe when nothing it loads reaches a package or unseen code; otherwise
    // its top level may only declare and call the runner's API or local functions that reach nothing unseen.
    found = registersTests(source)
      ? 'registers'
      : imports(source).unknown || imports(source).handsOutRunner
        ? 'open'
        : reachesNothingUnseen(source) || closedCollection(source, calls)
          ? 'safe'
          : 'open';
    verdicts.set(source, found);

    return found;
  };

  const plain = (node: ts.Expression): boolean => {
    const expression = skipParens(node);

    if (ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression))
      return plain(expression.expression);

    if (
      ts.isStringLiteralLike(expression) ||
      ts.isNumericLiteral(expression) ||
      ts.isBigIntLiteral(expression) ||
      expression.kind === ts.SyntaxKind.TrueKeyword ||
      expression.kind === ts.SyntaxKind.FalseKeyword ||
      expression.kind === ts.SyntaxKind.NullKeyword
    )
      return true;

    if (ts.isPrefixUnaryExpression(expression)) return plain(expression.operand);

    if (ts.isArrayLiteralExpression(expression)) return expression.elements.every(plain);

    return (
      ts.isObjectLiteralExpression(expression) &&
      expression.properties.every(
        (property) =>
          ts.isPropertyAssignment(property) &&
          !ts.isComputedPropertyName(property.name) &&
          plain(property.initializer),
      )
    );
  };
  const dataValue = (target: ts.Identifier): boolean => {
    let symbol = checker.getSymbolAtLocation(target);

    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const declarations = symbol?.declarations ?? [];

    return (
      declarations.length > 0 &&
      declarations.every(
        (declaration) =>
          ts.isVariableDeclaration(declaration) &&
          local(declaration.getSourceFile()) &&
          (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0 &&
          declaration.initializer !== undefined &&
          plain(declaration.initializer),
      )
    );
  };
  const calls: LocalCalls = { callee: localCallee, functionValue: (node) => functionValue(node), dataValue };

  return { imports, closure, verdict, local: calls };
}

/** Local functions a collection-time call may reach without opening the file (see `moduleSafety`). */
interface LocalCalls {
  /** Whether the call's callee is such a function. */
  callee(call: ts.CallExpression): boolean;
  /** Whether a name passed as an argument is such a function. */
  functionValue(node: ts.Identifier): boolean;
  /** Whether a name stands for a constant of plain data declared in a local module, whose properties run no code. */
  dataValue(node: ts.Identifier): boolean;
}

/** The local files a source names in its imports, re-exports and literal dynamic imports, in source order. */
const directImportsCache = new WeakMap<ts.SourceFile, ts.SourceFile[]>();

function directLocalImports(source: ts.SourceFile, checker: ts.TypeChecker, root: string): ts.SourceFile[] {
  const cached = directImportsCache.get(source);

  if (cached) return cached;
  const found: ts.SourceFile[] = [];

  for (const node of descendants(source)) {
    let specifier: ts.Expression | undefined;

    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier)
      specifier = node.moduleSpecifier;
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
      specifier = node.arguments[0];

    if (!specifier || !ts.isStringLiteralLike(specifier)) continue;
    const target = checker
      .getSymbolAtLocation(specifier)
      ?.declarations?.find((declaration) => ts.isSourceFile(declaration));

    if (!target || !ts.isSourceFile(target) || target.isDeclarationFile) continue;
    const relative = path.relative(root, path.resolve(target.fileName));

    if (
      relative.startsWith('..') ||
      path.isAbsolute(relative) ||
      relative.split(path.sep).includes('node_modules')
    )
      continue;
    found.push(target);
  }
  directImportsCache.set(source, found);

  return found;
}

/**
 * The local files a file loads, transitively: what its imports, re-exports and dynamic imports name. Each file's
 * own imports are read once per analysis, and so is the closure of each start file.
 */
const loadedFilesCache = new WeakMap<ts.SourceFile, ts.SourceFile[]>();

function loadedFiles(start: ts.SourceFile, checker: ts.TypeChecker, root: string): ts.SourceFile[] {
  const cached = loadedFilesCache.get(start);

  if (cached) return cached;
  const seen = new Set<ts.SourceFile>([start]);
  const queue = [start];

  for (let source = queue.shift(); source; source = queue.shift())
    for (const target of directLocalImports(source, checker, root)) {
      if (seen.has(target)) continue;
      seen.add(target);
      queue.push(target);
    }
  const result = [...seen].filter((source) => source !== start);
  loadedFilesCache.set(start, result);

  return result;
}

/**
 * The local files whose code a test file may run, followed symbol by symbol: an import of `{ f }` through a barrel
 * counts the file that declares `f`, not every module the barrel re-exports. A file counted is counted whole, and
 * its own imports are followed the same way. When in doubt a file is counted whole: a test left out would let a
 * mutant it kills survive. Counted whole are the targets of side-effect imports, of namespace imports used other
 * than as `ns.member`, of re-exports in a counted file, of `vi.mock`-style and dynamic imports, and every loaded file
 * whose top level runs more than declarations. Type-only imports count nothing.
 */
function usedDependencies(
  start: ts.SourceFile,
  checker: ts.TypeChecker,
  root: string,
  cache: Map<ts.SourceFile, ts.SourceFile[]>,
  resolveModule: ModuleResolver,
): string[] {
  const local = (file: ts.SourceFile | undefined): file is ts.SourceFile => {
    if (!file || file.isDeclarationFile) return false;
    const relative = path.relative(root, path.resolve(file.fileName));

    return !(
      relative.startsWith('..') ||
      path.isAbsolute(relative) ||
      relative.split(path.sep).includes('node_modules')
    );
  };
  const queue: ts.SourceFile[] = [start];
  const used = new Set<ts.SourceFile>([start]);

  // ES modules run the top level of every module they load, used or not.
  for (const source of loadedFiles(start, checker, root))
    if (hasLoadTimeEffects(source)) {
      used.add(source);
      queue.push(source);
    }

  for (let source = queue.shift(); source; source = queue.shift()) {
    let direct = cache.get(source);

    if (!direct) {
      direct = directlyUsedFiles(source, checker, resolveModule).filter(local);
      cache.set(source, direct);
    }

    for (const file of direct)
      if (!used.has(file)) {
        used.add(file);
        queue.push(file);
      }
  }

  return [...used]
    .filter((source) => source !== start)
    .map((source) => toPosixRelative(root, source.fileName))
    .sort();
}

type ModuleResolver = (name: string, containingFile: string) => ts.SourceFile | undefined;

/** The files whose code a file may run through its imports, re-exports, mocks and dynamic imports. */
function directlyUsedFiles(
  source: ts.SourceFile,
  checker: ts.TypeChecker,
  resolveModule: ModuleResolver,
): ts.SourceFile[] {
  const found = new Set<ts.SourceFile>();
  const moduleOf = (specifier: ts.Expression | undefined): ts.SourceFile | undefined => {
    if (!specifier || !ts.isStringLiteralLike(specifier)) return undefined;
    const declaration = checker.getSymbolAtLocation(specifier)?.declarations?.find(ts.isSourceFile);

    return declaration && ts.isSourceFile(declaration) ? declaration : undefined;
  };
  const whole = (file: ts.SourceFile | undefined) => {
    if (file) found.add(file);
  };
  // The files that declare what a name refers to, through every re-export; the module when that fails.
  const declared = (name: ts.Identifier, module: ts.SourceFile | undefined) => {
    let symbol = checker.getSymbolAtLocation(name);

    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const files = (symbol?.declarations ?? []).map((declaration) =>
      ts.isSourceFile(declaration) ? declaration : declaration.getSourceFile(),
    );

    if (files.length === 0) whole(module);

    for (const file of files) whole(file);
  };

  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) {
      const module = moduleOf(statement.moduleSpecifier);
      const clause = statement.importClause;

      // `import './setup'` runs the module for its effects.
      if (!clause) {
        whole(module);
        continue;
      }

      if (clause.isTypeOnly) continue;

      if (clause.name) declared(clause.name, module);
      const bindings = clause.namedBindings;

      if (bindings && ts.isNamedImports(bindings))
        for (const element of bindings.elements) if (!element.isTypeOnly) declared(element.name, module);

      if (bindings && ts.isNamespaceImport(bindings)) {
        const members = namespaceMembers(bindings.name, source, checker);

        if (members === null) whole(module);
        else for (const member of members) declared(member, module);
      }
      continue;
    }

    // What a file re-exports may be used by whoever imports it as a whole.
    if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && !statement.isTypeOnly)
      whole(moduleOf(statement.moduleSpecifier));
  }

  for (const node of descendants(source)) {
    if (!ts.isCallExpression(node)) continue;

    // `import('./x')`, and the modules `vi.mock('./x')` and friends replace or load.
    if (node.expression.kind === ts.SyntaxKind.ImportKeyword) whole(moduleOf(node.arguments[0]));
    else if (isModuleMockCall(node, checker)) {
      const name = node.arguments[0];

      if (name && ts.isStringLiteralLike(name)) whole(resolveModule(name.text, source.fileName));
    }
  }

  return [...found].filter((file) => file !== source);
}

/** Mock calls that name a module to replace or load (`vi.mock('./x')`, `vi.importActual('./x')`). */
const MODULE_MOCK_ROLES = new Set<MockCallRole>(['module_hoisted', 'module', 'module_access', 'module_late']);

function isModuleMockCall(node: ts.CallExpression, checker: ts.TypeChecker): boolean {
  const role = mockCall(node, checker);

  return role !== undefined && MODULE_MOCK_ROLES.has(role);
}

/**
 * The `member` names of a namespace import when every use of it is `ns.member`; null when it is also used
 * otherwise (passed on, spread, iterated), which may reach any export.
 */
function namespaceMembers(
  name: ts.Identifier,
  source: ts.SourceFile,
  checker: ts.TypeChecker,
): ts.Identifier[] | null {
  const symbol = checker.getSymbolAtLocation(name);
  const members: ts.Identifier[] = [];

  for (const node of descendants(source)) {
    if (!ts.isIdentifier(node) || node === name || checker.getSymbolAtLocation(node) !== symbol) continue;
    const parent = node.parent;

    if (ts.isPropertyAccessExpression(parent) && parent.expression === node && ts.isIdentifier(parent.name))
      members.push(parent.name);
    // `ns.Type` in a type annotation runs nothing.
    else if (ts.isQualifiedName(parent) && parent.left === node) continue;
    else return null;
  }

  return members;
}

/**
 * Whether loading a module runs more than declarations: anything at its top level other than imports, exports,
 * types, function declarations, classes without decorators or static initializers, enums, and `const`/`let`
 * bindings of literals and functions.
 */
function hasLoadTimeEffects(source: ts.SourceFile): boolean {
  const inert = (expression: ts.Expression | undefined): boolean => {
    if (!expression) return true;
    const value = skipParens(expression);

    return (
      ts.isLiteralExpression(value) ||
      ts.isNoSubstitutionTemplateLiteral(value) ||
      value.kind === ts.SyntaxKind.TrueKeyword ||
      value.kind === ts.SyntaxKind.FalseKeyword ||
      value.kind === ts.SyntaxKind.NullKeyword ||
      ts.isIdentifier(value) ||
      ts.isArrowFunction(value) ||
      ts.isFunctionExpression(value) ||
      (ts.isPrefixUnaryExpression(value) && inert(value.operand)) ||
      ((ts.isAsExpression(value) || ts.isSatisfiesExpression(value)) && inert(value.expression)) ||
      (ts.isArrayLiteralExpression(value) &&
        value.elements.every((element) => !ts.isSpreadElement(element) && inert(element))) ||
      (ts.isObjectLiteralExpression(value) &&
        value.properties.every(
          (property) =>
            (ts.isPropertyAssignment(property) &&
              !ts.isComputedPropertyName(property.name) &&
              inert(property.initializer)) ||
            ts.isShorthandPropertyAssignment(property) ||
            ts.isMethodDeclaration(property),
        ))
    );
  };

  return !source.statements.every((statement) => {
    if (
      ts.isImportDeclaration(statement) ||
      ts.isExportDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement) ||
      ts.isFunctionDeclaration(statement) ||
      ts.isEnumDeclaration(statement) ||
      ts.isModuleDeclaration(statement) ||
      ts.isEmptyStatement(statement)
    )
      return true;

    if (ts.isClassDeclaration(statement))
      return (
        !ts.getDecorators(statement)?.length &&
        statement.members.every(
          (member) =>
            !ts.isClassStaticBlockDeclaration(member) &&
            !(ts.canHaveDecorators(member) && ts.getDecorators(member)?.length) &&
            !(
              ts.isPropertyDeclaration(member) &&
              member.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword) &&
              !inert(member.initializer)
            ),
        ) &&
        (statement.heritageClauses ?? []).every((clause) =>
          clause.types.every((type) => ts.isIdentifier(type.expression)),
        )
      );

    if (ts.isVariableStatement(statement))
      return statement.declarationList.declarations.every(
        (declaration) => ts.isIdentifier(declaration.name) && inert(declaration.initializer),
      );

    if (ts.isExportAssignment(statement)) return inert(statement.expression);

    return false;
  });
}

const TEST_SUPPORT_DIRECTORIES = new Set(['test', 'tests', '__tests__', '__mocks__', 'e2e']);

/**
 * Whether a file (POSIX, relative to the root) lives in a test directory. Helpers next to the tests are test
 * code even when a broad include matches them: they are followed, not targets.
 */
export function isTestSupportPath(relative: string): boolean {
  return relative
    .split('/')
    .slice(0, -1)
    .some((segment) => TEST_SUPPORT_DIRECTORIES.has(segment));
}

function isTestSupportFile(root: string, file: string): boolean {
  return isTestSupportPath(toPosixRelative(root, file));
}

function bindingIdentifiers(name: ts.BindingName): ts.Identifier[] {
  if (ts.isIdentifier(name)) return [name];

  return name.elements.flatMap((element) =>
    ts.isBindingElement(element) ? bindingIdentifiers(element.name) : [],
  );
}

const moduleLoadCache = new WeakMap<ts.SourceFile, { opaque: boolean; unresolved: boolean }>();
const fileLoadCache = new WeakMap<ts.SourceFile, { opaque: boolean; unresolved: boolean }>();

/** `moduleLoadReach` of a test file and of every local file it imports, transitively. */
function fileLoadReach(source: ts.SourceFile, ctx: Ctx): { opaque: boolean; unresolved: boolean } {
  const cached = fileLoadCache.get(source);
  if (cached) return cached;
  const files = [
    source,
    ...localDependencies(source, ctx.checker, ctx.root).map((file) =>
      ctx.program.getSourceFile(path.resolve(ctx.root, file)),
    ),
  ].filter((file): file is ts.SourceFile => file !== undefined);
  const reach = files.map((file) => moduleLoadReach(file, ctx.checker));
  const result = { opaque: reach.some((r) => r.opaque), unresolved: reach.some((r) => r.unresolved) };
  fileLoadCache.set(source, result);
  return result;
}

/**
 * What a file runs when it loads: opaque calls outside any function, and relative imports or re-exports that do
 * not resolve (their module, if it exists at run time, is loaded and executed before the tests).
 */
function moduleLoadReach(
  source: ts.SourceFile,
  checker: ts.TypeChecker,
): { opaque: boolean; unresolved: boolean } {
  const cached = moduleLoadCache.get(source);
  if (cached) return cached;
  let opaque = false;
  let unresolved = false;
  const visit = (node: ts.Node) => {
    // A function body runs later, unless the function is invoked right away (an IIFE).
    if (isFunctionLike(node)) {
      let outer: ts.Node = node.parent;
      while (ts.isParenthesizedExpression(outer)) outer = outer.parent;
      const invoked = ts.isCallExpression(outer) && skipParens(outer.expression) === node;
      if (!invoked) return;
    }
    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && isOpaqueCall(node, checker)) opaque = true;
    const specifier =
      ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier : undefined;
    if (
      specifier &&
      ts.isStringLiteral(specifier) &&
      specifier.text.startsWith('.') &&
      !checker.getSymbolAtLocation(specifier)
    )
      unresolved = true;
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(source, visit);
  const result = { opaque, unresolved };
  moduleLoadCache.set(source, result);
  return result;
}

/**
 * Whether a file runs code out of process, loads modules at run time (dynamic import, `require`, `createRequire`),
 * or imports a relative module that does not resolve. With `looseRequires` (a file matched only by a directory glob,
 * see `primaryTestFile`), a top-level `const … = require('pkg')` whose bindings are used only inside functions binds
 * the package as a named import would, which is not a load static analysis misses.
 */
function hasUnseenReach(source: ts.SourceFile, checker: ts.TypeChecker, looseRequires = false): boolean {
  return descendants(source).some((node) => {
    if (
      looseRequires &&
      ts.isCallExpression(node) &&
      ts.isVariableDeclaration(node.parent) &&
      node.parent.initializer === node &&
      ts.isVariableStatement(node.parent.parent.parent) &&
      ts.isSourceFile(node.parent.parent.parent.parent) &&
      boundPackageRequire(node.parent)
    )
      return false;

    if (ts.isCallExpression(node) || ts.isNewExpression(node)) return isOpaqueCall(node, checker);
    const specifier =
      ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier : undefined;

    return (
      specifier !== undefined &&
      ts.isStringLiteral(specifier) &&
      specifier.text.startsWith('.') &&
      !checker.getSymbolAtLocation(specifier)
    );
  });
}

/**
 * `hasUnseenReach` for deciding whether a file may use the runner: a literal relative dynamic import that resolves
 * (`await import('./suite.mjs')`) is followed as a static import is, into what that module reaches in turn. Anything
 * else static analysis does not follow (a dynamic import of a package or of a name, a child process) counts.
 */
function reachesUnfollowed(
  source: ts.SourceFile,
  checker: ts.TypeChecker,
  seen = new Set<ts.SourceFile>(),
): boolean {
  if (seen.has(source)) return false;
  seen.add(source);

  return descendants(source).some((node) => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const argument = node.arguments[0] && skipParens(node.arguments[0]);
      const loaded =
        argument && ts.isStringLiteralLike(argument) && /^\.\.?\//.test(argument.text)
          ? dynamicallyImportedSource(node)
          : undefined;

      if (loaded !== undefined) return reachesUnfollowed(loaded, checker, seen);

      // A Node.js builtin other than the runner (`await import('node:path')`) loads no test code.
      if (
        argument &&
        ts.isStringLiteralLike(argument) &&
        !runner.modules.has(argument.text) &&
        (argument.text.startsWith('node:') || builtinModules.includes(argument.text.split('/')[0] ?? ''))
      )
        return false;
    }

    if (ts.isCallExpression(node) || ts.isNewExpression(node)) return isOpaqueCall(node, checker);
    const specifier =
      ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier : undefined;

    return (
      specifier !== undefined &&
      ts.isStringLiteral(specifier) &&
      specifier.text.startsWith('.') &&
      !checker.getSymbolAtLocation(specifier)
    );
  });
}

/** The relative module specifier a callee is imported from, when TypeScript cannot resolve that module. */
function unresolvedImportOf(callee: ts.Expression, ctx: Ctx): string | undefined {
  let current = skipParens(callee);

  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current))
    current = skipParens(current.expression);

  if (!ts.isIdentifier(current)) return undefined;

  for (const declaration of ctx.checker.getSymbolAtLocation(current)?.declarations ?? []) {
    const importDeclaration = ts.isImportSpecifier(declaration)
      ? declaration.parent.parent.parent
      : ts.isNamespaceImport(declaration)
        ? declaration.parent.parent
        : ts.isImportClause(declaration)
          ? declaration.parent
          : undefined;
    const specifier = importDeclaration?.moduleSpecifier;

    if (!specifier || !ts.isStringLiteral(specifier) || !specifier.text.startsWith('.')) continue;

    // Ask the checker, not resolveModuleName: it applies the importing file's ESM/CJS resolution mode.
    if (!ctx.checker.getSymbolAtLocation(specifier)) return specifier.text;
  }

  return undefined;
}

function projectSymbolId(
  input: ts.Symbol | undefined,
  checker: ts.TypeChecker,
  projectSet: Set<string>,
  root: string,
): string | undefined {
  let symbol = input;

  if (!symbol) return undefined;

  if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  const declaration = symbol.declarations?.find((item) =>
    projectSet.has(path.resolve(item.getSourceFile().fileName)),
  );

  if (!declaration) return undefined;

  return symbolId(toPosixRelative(root, declaration.getSourceFile().fileName), symbol.getName());
}

/** A call to a real mock API of the test runner, with the project symbols it replaces (if any). */
interface MockRecord {
  node: ts.CallExpression;
  /** A hoisted module mock (`vi.mock`) applies to every test in the file wherever it is written. */
  fileWide: boolean;
  targets: string[];
  /**
   * A mock that only stands for its targets when called itself, never replacing them (Node's `mock.fn(original)`,
   * a new function): the call that made it. Its targets count as mocked only for what the test reaches through it,
   * not for direct calls of the original.
   */
  through?: ts.CallExpression;
}

/**
 * Mock calls recorded as mocks of a test; loading a module (`module_access`) is not one, nor a replacement that only
 * later loads see (`module_late`): the code a test reaches through static imports stays the real one.
 */
const RECORDED_MOCK_ROLES = new Set<MockCallRole>([
  'module_hoisted',
  'module',
  'spy',
  'create',
  'wrap',
  'stub_global',
]);

/**
 * What `vi.<name>(...)` does (see `MockCallRole`), where `vi` is a mock object of the test runner, imported from its
 * module or the ambient global.
 */
function mockCall(node: ts.Expression, checker: ts.TypeChecker): MockCallRole | undefined {
  if (!ts.isCallExpression(node)) return undefined;
  const callee = skipParens(node.expression);

  // `mock.fn(...)` and `mock['fn'](...)`; a member read by a computed key is not known to be one.
  if (!ts.isPropertyAccessExpression(callee) && !ts.isElementAccessExpression(callee)) return undefined;
  const name = memberName(callee);

  if (name === undefined) return undefined;
  const holder = skipParens(callee.expression);

  // The mock API of a test's context (`t.mock.method(...)`, `t['mock'].method(...)`, Node's test runner).
  if (
    runner.mockContextMember !== undefined &&
    (ts.isPropertyAccessExpression(holder) || ts.isElementAccessExpression(holder)) &&
    memberName(holder) === runner.mockContextMember &&
    ts.isIdentifier(skipParens(holder.expression)) &&
    isTestContext(skipParens(holder.expression) as ts.Identifier, checker)
  )
    return runner.mockCalls.get(name);

  // The same, destructured from the context (`({ mock }) => mock.method(…)`).
  if (runner.mockContextMember !== undefined && ts.isIdentifier(holder)) {
    const destructured = contextMemberPath(holder, checker);

    if (destructured?.length === 1 && destructured[0] === runner.mockContextMember)
      return runner.mockCalls.get(name);
  }

  return runnerMockObject(holder, checker) ? runner.mockCalls.get(name) : undefined;
}

/**
 * Whether a declaration is a `const` that binds one of the runner's modules (or members of it) with a plain
 * `require`, at the top level or inside a function (`const { mock } = require('node:test')` in a test).
 */
function requiresRunnerConst(node: ts.Node): node is ts.VariableDeclaration {
  return (
    ts.isVariableDeclaration(node) &&
    node.initializer !== undefined &&
    (ts.getCombinedNodeFlags(node) & ts.NodeFlags.Const) !== 0 &&
    runner.modules.has(requiredModule(node.initializer) ?? '')
  );
}

/** Whether a `require(...)` call loads one of the runner's modules. */
function requiresRunnerModule(node: ts.Expression): boolean {
  return (
    ts.isCallExpression(node) &&
    requireFunction(node.expression) &&
    node.arguments.length === 1 &&
    ts.isStringLiteralLike(node.arguments[0] as ts.Expression) &&
    runner.modules.has((node.arguments[0] as ts.StringLiteralLike).text)
  );
}

/**
 * Whether an expression is the runner's mock object (`vi`, Node's `mock`): imported from the runner's module (under
 * any name), an ambient global of that name, bound by a top-level `require` of the module (`const { mock } =
 * require('node:test')`, `const mock = require('node:test').mock`), or read as a member of the module itself
 * (`nt.mock` with `nt` the required, default-imported or namespace-imported module, `require('node:test').mock`).
 */
function runnerMockObject(expression: ts.Expression, checker: ts.TypeChecker): boolean {
  if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) {
    if (!runner.mockObjects.has(memberName(expression) ?? '')) return false;
    let base = skipParens(expression.expression);
    let throughDefault = false;

    // `nt.default.mock` with `nt` a namespace import: the module's default export holds the same mock object. Only a
    // namespace has `default`: the default import and a `require` of the module (CommonJS) are the `test` function,
    // whose `default` is undefined.
    if (
      (ts.isPropertyAccessExpression(base) || ts.isElementAccessExpression(base)) &&
      memberName(base) === 'default'
    ) {
      base = skipParens(base.expression);
      throughDefault = true;
    }

    if (requiresRunnerModule(base)) return !throughDefault;

    if (!ts.isIdentifier(base)) return false;
    const declarations = checker.getSymbolAtLocation(base)?.declarations ?? [];

    return (
      declarations.length > 0 &&
      declarations.every(
        (declaration) =>
          ((ts.isNamespaceImport(declaration) || (ts.isImportClause(declaration) && !throughDefault)) &&
            importsRunnerModule(declaration)) ||
          (!throughDefault &&
            ts.isVariableDeclaration(declaration) &&
            requiresRunnerConst(declaration) &&
            requiresRunnerModule(skipParens(declaration.initializer as ts.Expression))),
      )
    );
  }

  if (!ts.isIdentifier(expression)) return false;
  const declarations = checker.getSymbolAtLocation(expression)?.declarations ?? [];

  // A global the project's types do not declare (Jest's `jest` without its types installed).
  if (declarations.length === 0) return runner.mockObjects.has(expression.text);

  return declarations.every((declaration) => {
    if (ts.isImportSpecifier(declaration))
      return (
        importsRunnerModule(declaration) &&
        runner.mockObjects.has((declaration.propertyName ?? declaration.name).text)
      );

    if (ts.isBindingElement(declaration)) {
      const holder = declaration.parent.parent;
      const key = declaration.propertyName ?? declaration.name;

      return (
        ts.isVariableDeclaration(holder) &&
        requiresRunnerConst(holder) &&
        requiresRunnerModule(skipParens(holder.initializer as ts.Expression)) &&
        ts.isIdentifier(key) &&
        runner.mockObjects.has(key.text)
      );
    }

    if (ts.isVariableDeclaration(declaration)) {
      const value = declaration.initializer && skipParens(declaration.initializer);

      return (
        requiresRunnerConst(declaration) &&
        value !== undefined &&
        ts.isPropertyAccessExpression(value) &&
        runner.mockObjects.has(value.name.text) &&
        requiresRunnerModule(skipParens(value.expression))
      );
    }

    // The runner's ambient global (`vi` with Vitest's globals, `jest`).
    return declaration.getSourceFile().isDeclarationFile && runner.mockObjects.has(expression.text);
  });
}

/** Whether an import clause, namespace import or import specifier comes from one of the runner's modules. */
function importsRunnerModule(
  declaration: ts.ImportClause | ts.NamespaceImport | ts.ImportSpecifier,
): boolean {
  let node: ts.Node = declaration;

  while (!ts.isImportDeclaration(node) && node.parent) node = node.parent;

  return (
    ts.isImportDeclaration(node) &&
    !node.importClause?.isTypeOnly &&
    ts.isStringLiteral(node.moduleSpecifier) &&
    runner.modules.has(node.moduleSpecifier.text)
  );
}

/**
 * Whether an identifier is the context a runner hands a test, hook or suite callback (its first parameter, under any
 * name), also the context of a subtest registered through one (`t.test('child', (child) => …)`).
 */
function isTestContext(identifier: ts.Identifier, checker: ts.TypeChecker, depth = 0): boolean {
  const declaration = checker.getSymbolAtLocation(identifier)?.valueDeclaration;

  if (depth > ALIAS_DEPTH) return false;

  // `const context = t`: an alias of a context is one.
  if (
    declaration &&
    ts.isVariableDeclaration(declaration) &&
    ts.isIdentifier(declaration.name) &&
    (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0 &&
    declaration.initializer
  ) {
    const value = skipValueWrappers(declaration.initializer);

    return ts.isIdentifier(value) && isTestContext(value, checker, depth + 1);
  }

  if (!declaration || !ts.isParameter(declaration)) return false;

  // A context parameter written anywhere (`t = fake`) may hold anything.
  if (ts.isIdentifier(declaration.name) && !bindingFixed(declaration.name, checker)) return false;

  return isContextParameter(declaration, checker, depth);
}

/**
 * The members of a test context a name destructured from one stands for (`({ assert }) => …` binds `assert` to
 * `t.assert`, `({ assert: { equal } }) => …` binds `equal` to `t.assert.equal`), outermost first; undefined for a
 * name not destructured from a context parameter (a rest element, a computed key, any other pattern).
 */
function contextMemberPath(
  identifier: ts.Identifier,
  checker: ts.TypeChecker,
  depth = 0,
): string[] | undefined {
  const declaration = checker.getSymbolAtLocation(identifier)?.valueDeclaration;

  if (!declaration || !ts.isBindingElement(declaration)) return undefined;

  // A name written anywhere (`({ expect: e }) => { e = fake; … }`) may hold anything.
  if (ts.isIdentifier(declaration.name) && !bindingFixed(declaration.name, checker)) return undefined;
  const path: string[] = [];
  let node: ts.Node = declaration;

  while (ts.isBindingElement(node)) {
    const key = node.propertyName ?? node.name;

    if (node.dotDotDotToken || !ts.isObjectBindingPattern(node.parent)) return undefined;

    if (!(ts.isIdentifier(key) || ts.isStringLiteralLike(key))) return undefined;
    path.unshift(key.text);
    node = node.parent.parent;
  }

  if (ts.isParameter(node)) return isContextParameter(node, checker, 0) ? path : undefined;

  // `const { assert } = t` in the body: destructured from the context, or from a member already destructured from it.
  if (
    ts.isVariableDeclaration(node) &&
    node.initializer &&
    (ts.getCombinedNodeFlags(node) & ts.NodeFlags.Const) !== 0 &&
    depth < ALIAS_DEPTH
  ) {
    const value = skipValueWrappers(node.initializer);

    if (!ts.isIdentifier(value)) return undefined;

    if (isTestContext(value, checker)) return path;
    const prefix = contextMemberPath(value, checker, depth + 1);

    return prefix ? [...prefix, ...path] : undefined;
  }

  return undefined;
}

/** Whether a function's parameter is the context its runner hands it (see `isTestContext`), under any name or pattern. */
function isContextParameter(
  declaration: ts.ParameterDeclaration,
  checker: ts.TypeChecker,
  depth: number,
): boolean {
  const fn = declaration.parent;

  // Only for a runner that hands one (not Jest, whose first argument is `done`), at the position the callback takes
  // it: a table row comes first with `each`, before the context with `for`.
  if (!runner.testContext || !isFunctionLike(fn)) return false;

  // A function passed by name as a test, suite or hook callback (`test('x', check)`), read as the callback of the
  // registration being analysed: the context is the parameter at the position that registration hands it.
  if (contextCallback === fn)
    return contextCallbackIndex !== undefined && fn.parameters[contextCallbackIndex] === declaration;
  const index = contextIndexOf(fn, checker);

  if (index === undefined || fn.parameters[index] !== declaration) return false;
  // A local function followed from its calls: a context only when every path to it hands it one (see `contextReach`);
  // one also reached with a plain object (`check({ assert: { equal() {} } })`) is not, and the calls that may hand it a
  // real context are opaque instead (`handsContextToMixedCallback`).
  const reach = contextReach(fn.getSourceFile(), checker);

  if (index === 0 && (reach.real.has(fn) || reach.fake.has(fn) || reach.unknown.has(fn)))
    return reach.real.has(fn) && !reach.fake.has(fn) && !reach.unknown.has(fn);

  if (!isFunction(fn)) return false;
  const call = fn.parent;

  if (!ts.isCallExpression(call) || !call.arguments.includes(fn)) return false;
  const callee = skipParens(call.expression);

  // A registration of the runner first (`nt.test(…)` with `nt` its namespace is one); `t.test(…)` on a context is a
  // subtest.
  if (
    testRegistration(call) !== undefined ||
    describeRegistration(call) !== undefined ||
    runner.hooks.has(runnerExport(callee)?.name ?? '')
  )
    return true;

  return (
    ts.isPropertyAccessExpression(callee) &&
    callee.name.text === 'test' &&
    ts.isIdentifier(callee.expression) &&
    isTestContext(callee.expression, checker, depth + 1)
  );
}

/** The function passed by name (`test('x', check)`) that `analyzeTest` is reading as the test's callback, if any. */
let contextCallback: ts.Node | undefined;
/** Where the registration `analyzeTest` is reading hands `contextCallback` the context. */
let contextCallbackIndex: number | undefined;

/**
 * Whether a variable is never written after its declaration. Every write form counts: `x = …` and compound
 * assignments, `x++` and `x--`, a target of a destructuring assignment at any depth (`[x] = …`, `({ x } = …)`,
 * `({ a: x } = …)`, `({ a: [x] } = …)`, with or without defaults), and `for (x of …)` / `for (x in …)`. A name in an
 * object or array literal that is not such a target (`() => ({ x })`, `f([x])`) is only read.
 */
function neverReassigned(declaration: ts.VariableDeclaration, checker: ts.TypeChecker): boolean {
  const symbol = checker.getSymbolAtLocation(declaration.name);

  return symbol !== undefined && !symbolWritten(symbol, declaration.getSourceFile(), checker);
}

/** Whether a name always holds what it was bound to: a `const` does; any other only when nothing writes it. */
function bindingFixed(name: ts.Identifier, checker: ts.TypeChecker): boolean {
  if (ts.getCombinedNodeFlags(name.parent) & ts.NodeFlags.Const) return true;
  const symbol = checker.getSymbolAtLocation(name);

  return symbol !== undefined && !symbolWritten(symbol, name.getSourceFile(), checker);
}

/** Files whose global writes are being read right now (see `globalWrites`). */
const computingGlobals = new WeakSet<ts.SourceFile>();

/** Per file: a global (`declare global { var expect }`) is written or not in each file on its own. */
const writtenSymbols = new WeakMap<ts.SourceFile, WeakMap<ts.Symbol, boolean>>();

/** What a file writes of globals: plain names, members of the global object, and whether the global object escapes. */
function globalWrites(source: ts.SourceFile): { plain: Set<string>; global: Set<string>; escaped: boolean } {
  let names = writtenGlobals.get(source);

  if (names === undefined) {
    const found = { plain: new Set<string>(), global: new Set<string>(), escaped: false };
    computingGlobals.add(source);

    try {
      // The global object, also through an alias (`const g = globalThis`).
      const globalObject = (expression: ts.Expression, depth = 0): boolean => {
        const value = skipValueWrappers(expression);

        if (!ts.isIdentifier(value) || depth > ALIAS_DEPTH) return false;

        const symbol = runnerChecker && valueSymbolAt(value, runnerChecker);
        const declarations = symbol?.declarations ?? [];

        // The global object itself: not a local of that name (`const globalThis = {}` in some scope).
        if (GLOBAL_OBJECTS.has(value.text))
          return declarations.every((declaration) => ambientDeclaration(declaration));
        const declaration = symbol?.valueDeclaration;

        return (
          declaration !== undefined &&
          ts.isVariableDeclaration(declaration) &&
          declaration.initializer !== undefined &&
          globalObject(declaration.initializer, depth + 1)
        );
      };

      for (const node of descendants(source)) {
        if (
          ts.isBinaryExpression(node) &&
          node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
        ) {
          const target = skipValueWrappers(node.left);

          // `expect = …` of a name nothing declares (a local `let expect` is another variable), and
          // `globalThis.expect = …`.
          if (
            ts.isIdentifier(target) &&
            !(runnerChecker?.getSymbolAtLocation(target)?.declarations?.length ?? 0)
          )
            found.plain.add(target.text);
          else if (
            (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) &&
            globalObject(target.expression)
          )
            found.global.add(memberName(target) ?? COMPUTED_MEMBER);
        }

        // The global object handed on (`set(globalThis)`, `Object.assign(globalThis, …)`, `let g = globalThis`, put in a
        // literal): what is written through it is not followed. Only a member of it, a `const` alias and `typeof` are.
        if (ts.isIdentifier(node) && globalObject(node) && !followedGlobalUse(node)) found.escaped = true;

        // Code made from a string (`Function('return this')()`, `(0, eval)('this')`, `eval(…)`) may reach it.
        if (
          (ts.isCallExpression(node) || ts.isNewExpression(node)) &&
          codeFromString(node.expression, globalObject)
        )
          found.escaped = true;

        // The global `eval` or `Function` named anywhere else (`const e = eval`, `Reflect.apply(eval, …)`,
        // `eval.call(…)`, `globalThis.Function` read): it may be called later in a way not followed.
        if (
          (ts.isIdentifier(node) ||
            ts.isPropertyAccessExpression(node) ||
            ts.isElementAccessExpression(node)) &&
          globalCodeFromString(node, globalObject)
        )
          found.escaped = true;

        // `Object.defineProperty(globalThis, 'expect', …)`, `Reflect.defineProperty(…)`.
        if (ts.isCallExpression(node)) {
          const callee = skipParens(node.expression);
          const [target, key] = node.arguments;

          if (
            ts.isPropertyAccessExpression(callee) &&
            DESCRIPTOR_WRITERS.has(callee.name.text) &&
            target !== undefined &&
            globalObject(target)
          )
            found.global.add(key && ts.isStringLiteralLike(key) ? key.text : COMPUTED_MEMBER);

          // `Object.assign(globalThis, { manifest })`: the names written are those of the literals.
          const keys = assignedKeys(node);

          if (keys !== undefined && target !== undefined && globalObject(target))
            for (const each of keys) found.global.add(each);
        }
      }
    } finally {
      computingGlobals.delete(source);
    }
    names = found;
    writtenGlobals.set(source, names);
  }

  return names;
}

/**
 * Whether the name a global or a binding is read through is written anywhere in its file (`expect = fake`,
 * `require = fake`): by symbol when the checker knows it, else (a global without types) by any `name = …`.
 */
function nameRebound(identifier: ts.Identifier): boolean {
  const source = identifier.getSourceFile();

  // Asked while this file's writes are being read (an alias followed from inside that scan): not known yet.
  if (computingGlobals.has(source)) {
    provisionalAnswers++;

    return true;
  }
  const symbol = runnerChecker?.getSymbolAtLocation(identifier);
  const names = globalWrites(source);

  // Written through the global object (or under a name not read): may be any global. Only a name that is a global
  // (declared ambiently, or not at all) reads it; an import or a local is its own binding.
  const global =
    !symbol || (symbol.declarations ?? []).every((declaration) => ambientDeclaration(declaration));

  if (global && (names.global.has(identifier.text) || names.global.has(COMPUTED_MEMBER))) return true;

  if (symbol && runnerChecker) return symbolWritten(symbol, source, runnerChecker);

  return names.plain.has(identifier.text);
}

/** The variable a name stands for: in a shorthand property (`{ holder }`), the variable, not the property. */
function valueSymbolAt(identifier: ts.Identifier, checker: ts.TypeChecker): ts.Symbol | undefined {
  const parent = identifier.parent;

  return ts.isShorthandPropertyAssignment(parent) && parent.name === identifier
    ? checker.getShorthandAssignmentValueSymbol(parent)
    : checker.getSymbolAtLocation(identifier);
}

/** Whether a name stands for a global (declared ambiently, or not at all), not an import or a local. */
function globalName(identifier: ts.Identifier): boolean {
  const symbol = runnerChecker?.getSymbolAtLocation(identifier);

  return !symbol || (symbol.declarations ?? []).every((declaration) => ambientDeclaration(declaration));
}

/**
 * Whether a global may have been rebound in a way not followed: the file hands the global object on, or runs code
 * made from a string (see `globalWrites`). Whether it was is unknown.
 */
function globalMaybeRebound(identifier: ts.Identifier): boolean {
  if (computingGlobals.has(identifier.getSourceFile())) {
    provisionalAnswers++;

    return true;
  }

  return globalName(identifier) && globalWrites(identifier.getSourceFile()).escaped;
}

/**
 * Whether a use of the global object (or a `const` alias of it) is followed: a member of it read or written, the
 * initializer of a `const` alias, the operand of `typeof`, or the name an alias declares.
 */
function followedGlobalUse(node: ts.Identifier): boolean {
  const own = node.parent;

  // Not a use of a value: a name a declaration or property gives (`declare global { … }`, `x.global`, `{ window: 1 }`),
  // or a type.
  if (
    inTypePosition(node) ||
    ((ts.isPropertyAccessExpression(own) ||
      ts.isPropertyAssignment(own) ||
      ts.isModuleDeclaration(own) ||
      ts.isMethodDeclaration(own) ||
      ts.isPropertyDeclaration(own) ||
      ts.isPropertySignature(own) ||
      ts.isParameter(own) ||
      ts.isBindingElement(own) ||
      ts.isFunctionDeclaration(own) ||
      ts.isClassDeclaration(own)) &&
      (own as ts.NamedDeclaration).name === node)
  )
    return true;
  let use: ts.Node = node;

  while (valueWrapper(use.parent)) use = use.parent;
  const parent = use.parent;

  if (
    (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
    parent.expression === use
  )
    return true;

  if (ts.isTypeOfExpression(parent)) return true;

  // Compared (`this !== globalThis`): read, not handed on.
  if (
    ts.isBinaryExpression(parent) &&
    [
      ts.SyntaxKind.EqualsEqualsEqualsToken,
      ts.SyntaxKind.ExclamationEqualsEqualsToken,
      ts.SyntaxKind.EqualsEqualsToken,
      ts.SyntaxKind.ExclamationEqualsToken,
    ].includes(parent.operatorToken.kind)
  )
    return true;

  // `Object.assign(globalThis, { manifest })` with every source an object literal of named properties: read as writes
  // of those names (see `assignedKeys`).
  if (ts.isCallExpression(parent) && parent.arguments[0] === use && assignedKeys(parent) !== undefined)
    return true;

  // `Object.defineProperty(globalThis, 'expect', …)`: a property named in place, read as a write of it.
  if (ts.isCallExpression(parent) && parent.arguments[0] === use) {
    const callee = skipParens(parent.expression);
    const key = parent.arguments[1];

    if (
      ts.isPropertyAccessExpression(callee) &&
      DESCRIPTOR_WRITERS.has(callee.name.text) &&
      callee.name.text !== 'defineProperties' &&
      callee.name.text !== 'setPrototypeOf' &&
      key !== undefined &&
      ts.isStringLiteralLike(key)
    )
      return true;
  }

  if (ts.isVariableDeclaration(parent))
    return (
      parent.name === node ||
      (parent.initializer === use && (ts.getCombinedNodeFlags(parent) & ts.NodeFlags.Const) !== 0)
    );

  return false;
}

/**
 * The property names an `Object.assign(target, …)` call writes when every source is an object literal of properties
 * named in place (no spread, no computed key); undefined for any other call.
 */
function assignedKeys(call: ts.CallExpression): string[] | undefined {
  const callee = skipParens(call.expression);

  if (
    !ts.isPropertyAccessExpression(callee) ||
    callee.name.text !== 'assign' ||
    !ts.isIdentifier(callee.expression) ||
    callee.expression.text !== 'Object'
  )
    return undefined;
  const keys: string[] = [];

  for (const source of call.arguments.slice(1)) {
    const value = skipValueWrappers(source);

    if (!ts.isObjectLiteralExpression(value)) return undefined;

    for (const property of value.properties) {
      const name = property.name;

      if (
        ts.isSpreadAssignment(property) ||
        name === undefined ||
        !(ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name))
      )
        return undefined;
      keys.push(name.text);
    }
  }

  return keys;
}

/**
 * Whether a node names the global `eval` or `Function` as a value: the name itself where nothing local declares it
 * (not a property name, a declared name or a type), or that member of the global object. Destructured from the global
 * object (`const { eval: ev } = globalThis`) counts through the key.
 */
function globalCodeFromString(
  node: ts.Identifier | ts.PropertyAccessExpression | ts.ElementAccessExpression,
  globalObject: (expression: ts.Expression) => boolean,
): boolean {
  const dynamic = (name: string | undefined) => name === 'Function' || name === 'eval';

  // `globalThis.Function`, `window['eval']`: the same, also only checked against (`typeof globalThis.Function`).
  if (!ts.isIdentifier(node))
    return dynamic(memberName(node)) && globalObject(node.expression) && !comparedOnly(node);

  if (!dynamic(node.text) || inTypePosition(node)) return false;
  const parent = node.parent;

  // `const { eval: ev } = globalThis`: the key read from the global object.
  if (ts.isBindingElement(parent) && (parent.propertyName ?? parent.name) === node) {
    const holder = parent.parent.parent;

    return (
      ts.isVariableDeclaration(holder) && holder.initializer !== undefined && globalObject(holder.initializer)
    );
  }

  if (
    (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
    ((ts.isPropertyAssignment(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent)) &&
      (parent as ts.NamedDeclaration).name === node) ||
    comparedOnly(node)
  )
    return false;

  return globalName(node);
}

/**
 * Whether a value is only compared or checked against, never handed on to be called: the operand of `typeof`, of a
 * comparison or the right of `instanceof`, or an argument of an assertion (`expect.any(Function)`,
 * `expect(f).toBeInstanceOf(Function)`).
 */
function comparedOnly(node: ts.Expression): boolean {
  let use: ts.Node = node;

  while (valueWrapper(use.parent)) use = use.parent;
  const parent = use.parent;

  if (ts.isTypeOfExpression(parent)) return true;

  if (ts.isBinaryExpression(parent))
    return [
      ts.SyntaxKind.EqualsEqualsEqualsToken,
      ts.SyntaxKind.ExclamationEqualsEqualsToken,
      ts.SyntaxKind.EqualsEqualsToken,
      ts.SyntaxKind.ExclamationEqualsToken,
      ts.SyntaxKind.InstanceOfKeyword,
    ].includes(parent.operatorToken.kind);

  if (!ts.isCallExpression(parent) || !parent.arguments.some((argument) => argument === use)) return false;
  let root: ts.Expression = parent.expression;

  while (
    ts.isPropertyAccessExpression(root) ||
    ts.isElementAccessExpression(root) ||
    ts.isCallExpression(root)
  )
    root = skipParens(root.expression);

  // The runner's own assertion only (`function assert(f) { f(code) }` is not): resolved by what the name is bound to,
  // not by whether it was written again, which this is part of deciding.
  return (
    ts.isIdentifier(root) &&
    (runner.expect.has(root.text) || runner.assertObjects.has(root.text) || root.text === 'assert') &&
    assertionBinding(root) === 'runner'
  );
}

/**
 * Whether a callee is the global `Function` or `eval`, which run code made from a string: by its own name with nothing
 * local declaring it, directly or not (`(0, eval)`), or as a member of the global object (`globalThis.eval`,
 * `window.Function`). A method of that name (`parser.eval(1)`) or a local `Function` is not.
 */
function codeFromString(
  callee: ts.Expression,
  globalObject: (expression: ts.Expression) => boolean,
): boolean {
  let value = skipValueWrappers(callee);

  while (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.CommaToken)
    value = skipValueWrappers(value.right);
  const dynamic = (name: string | undefined) => name === 'Function' || name === 'eval';

  if (ts.isIdentifier(value)) return dynamic(value.text) && globalName(value);

  return (
    (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value)) &&
    dynamic(memberName(value)) &&
    globalObject(value.expression)
  );
}

/** Methods of the standard library that run the callbacks they are given during the call and keep none. */
const CONSUMING_METHODS = new Set([
  'map',
  'forEach',
  'filter',
  'reduce',
  'reduceRight',
  'some',
  'every',
  'find',
  'findIndex',
  'findLast',
  'findLastIndex',
  'flatMap',
  'sort',
  'toSorted',
  'from',
]);
/** Calls that define or redefine a property (`Object.defineProperty(o, 'x', { get })`), or replace a prototype. */
const DESCRIPTOR_WRITERS = new Set([
  'defineProperty',
  'defineProperties',
  'setPrototypeOf',
  '__defineGetter__',
  '__defineSetter__',
]);

/** The names each file assigns, for globals the checker does not know: plainly, or through the global object. */
const writtenGlobals = new WeakMap<
  ts.SourceFile,
  { plain: Set<string>; global: Set<string>; escaped: boolean }
>();

/** Whether a file writes a variable anywhere (see `neverReassigned` for the forms). */
function symbolWritten(symbol: ts.Symbol, source: ts.SourceFile, checker: ts.TypeChecker): boolean {
  let perFile = writtenSymbols.get(source);

  if (perFile === undefined) {
    perFile = new WeakMap();
    writtenSymbols.set(source, perFile);
  }
  const cached = perFile.get(symbol);

  if (cached !== undefined) return cached;
  /** Whether a literal (or a name in one) is the target of a destructuring assignment or a `for…in/of` head. */
  const writtenPattern = (node: ts.Node): boolean => {
    let target: ts.Node = node;

    for (;;) {
      const parent: ts.Node = target.parent;

      if (
        valueWrapper(parent) ||
        ts.isArrayLiteralExpression(parent) ||
        ts.isObjectLiteralExpression(parent) ||
        ts.isSpreadElement(parent) ||
        ts.isSpreadAssignment(parent) ||
        (ts.isShorthandPropertyAssignment(parent) && parent.name === target) ||
        (ts.isPropertyAssignment(parent) && parent.initializer === target) ||
        // A default in a pattern (`[x = 1] = …`): `x` is the target.
        (ts.isBinaryExpression(parent) &&
          parent.left === target &&
          parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          (ts.isArrayLiteralExpression(parent.parent) ||
            ts.isPropertyAssignment(parent.parent) ||
            ts.isSpreadElement(parent.parent)))
      ) {
        target = parent;
        continue;
      }

      if (target === node) return false;

      // Anywhere else (`() => ({ expect })`, `return [x]`, `f({ x })`, `{ ...x }`) the literal only reads it.
      return (
        (ts.isBinaryExpression(parent) &&
          parent.left === target &&
          parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) ||
        ((ts.isForOfStatement(parent) || ts.isForInStatement(parent)) && parent.initializer === target)
      );
    }
  };
  const assigned = (node: ts.Identifier): boolean => {
    let target: ts.Node = node;

    while (valueWrapper(target.parent)) target = target.parent;
    const parent = target.parent;

    if (
      ts.isBinaryExpression(parent) &&
      parent.left === target &&
      parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    )
      return true;

    if (
      (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) &&
      (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken)
    )
      return true;

    if ((ts.isForOfStatement(parent) || ts.isForInStatement(parent)) && parent.initializer === target)
      return true;

    return writtenPattern(node);
  };

  const name = symbol.getName();
  const written = identifiersNamed(source, name).some((node) => {
    // The name of a shorthand property stands for the variable (`({ x } = …)`, `{ x }`).
    const resolved =
      ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
        ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : checker.getSymbolAtLocation(node);

    return resolved === symbol && assigned(node);
  });

  perFile.set(symbol, written);

  return written;
}

/** Whether a name is written in a type (`typeof t`, an annotation, the type of `satisfies`), which runs nothing. */
function inTypePosition(node: ts.Node): boolean {
  for (let current = node.parent; current && !ts.isSourceFile(current); current = current.parent) {
    if (ts.isTypeNode(current)) return true;

    if (ts.isStatement(current) || ts.isExpressionStatement(current) || isFunctionLike(current)) return false;
  }

  return false;
}

/** Whether a declaration is in TypeScript's own default library (`lib.*.d.ts`), not a package's or a project's `.d.ts`. */
function defaultLibrary(declaration: ts.Node): boolean {
  const file = declaration.getSourceFile();

  // By where the compiler's own library is, so a file in the project named alike (`typescript/lib/lib.x.d.ts`) is not.
  return file.isDeclarationFile && path.dirname(path.resolve(file.fileName)) === DEFAULT_LIBRARY_DIRECTORY;
}

const DEFAULT_LIBRARY_DIRECTORY = path.dirname(path.resolve(ts.getDefaultLibFilePath({})));

/**
 * Whether a test's callback uses its context in any way but a direct member call the inventory reads: the context
 * parameter, the members destructured from it, and every `const` alias of them (also through a cast or a
 * destructuring) may only be the root of a member chain that is called (`t.assert.equal(…)`, `t.mock.fn()`,
 * `t.test(…)`, `ctx.expect(…)`), be called themselves (`({ expect }) => expect(x)`), or have a member read where it
 * reads nothing (`t.name` in a template). Anything else (handed to a call, stored, returned, spread, assigned, a rest
 * element, `arguments`) may lead to assertions the inventory does not see.
 */
function contextUseUnfollowed(
  fn: ts.SignatureDeclaration,
  parameter: ts.ParameterDeclaration,
  checker: ts.TypeChecker,
): boolean {
  const body = (fn as ts.FunctionLikeDeclaration).body;

  if (!body) return false;

  if (readsArguments(fn) || parameter.dotDotDotToken) return true;
  const symbols = new Set<ts.Symbol>();
  // How many aliases away from the parameter each name is: counting assertions follows no more than `ALIAS_DEPTH`.
  const depths = new Map<ts.Symbol, number>();
  const declarations = new Set<ts.Node>();
  const bind = (name: ts.BindingName, depth: number): boolean => {
    if (ts.isIdentifier(name)) {
      const symbol = checker.getSymbolAtLocation(name);

      if (symbol) {
        symbols.add(symbol);
        depths.set(symbol, depth);
      }
      declarations.add(name);

      return true;
    }

    return name.elements.every(
      (element) =>
        ts.isOmittedExpression(element) ||
        (!element.dotDotDotToken &&
          (!element.propertyName ||
            !ts.isComputedPropertyName(element.propertyName) ||
            ts.isStringLiteralLike(skipParens(element.propertyName.expression))) &&
          bind(element.name, depth)),
    );
  };

  if (!bind(parameter.name, 0)) return true;
  // Not what subtests known not to run hold (`t.test(name, { skip: true }, fn)`); those whose options cannot be read count.
  const notRun = skippedSubtestBodies(body, checker).definite;
  const resolve = (node: ts.Identifier) =>
    ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : checker.getSymbolAtLocation(node);
  const all = descendants(body);
  // Nor what a closure bound to a `const` that is never named again holds (`const unused = () => sink(t)`), or a
  // function declared and never named (`function unused() { return t; }`): it is never called and goes nowhere. A closure written inline anywhere, or whose name is used in any way, counts.
  // A direct `eval` or a `with` may name any of them.
  const dynamicScope = all.some(
    (node) =>
      ts.isWithStatement(node) ||
      (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'eval'),
  );
  const unusedClosures = all.flatMap((node) => {
    if (dynamicScope) return [];
    let closure: ts.Node;
    let name: ts.Identifier;

    // A function declared and never named, before or after it (it is hoisted), is never called either.
    if (ts.isFunctionDeclaration(node) && node.name !== undefined && node.body !== undefined) {
      closure = node;
      name = node.name;
    } else {
      if (
        !ts.isVariableDeclaration(node) ||
        !ts.isIdentifier(node.name) ||
        !node.initializer ||
        (ts.getCombinedNodeFlags(node) & ts.NodeFlags.Const) === 0
      )
        return [];
      closure = skipValueWrappers(node.initializer);

      if (!ts.isArrowFunction(closure) && !ts.isFunctionExpression(closure)) return [];
      name = node.name;
    }
    const symbol = checker.getSymbolAtLocation(name);
    const named =
      symbol === undefined ||
      all.some(
        (each) =>
          ts.isIdentifier(each) &&
          each !== name &&
          each.text === name.text &&
          !contains(closure, each) &&
          resolve(each) === symbol,
      );

    return named ? [] : [closure];
  });
  const nodes = [body, ...all].filter(
    (node) => !notRun.some((fn) => contains(fn, node)) && !unusedClosures.some((fn) => contains(fn, node)),
  );

  // `const c = t`, `const c = t as Ctx`, `const { assert } = t`: aliases, followed in turn.
  // Each declaration is taken once (a destructuring pattern too), so the loop ends when no new alias is found.
  const aliases = new Set<ts.Node>();

  for (let added = true, rounds = 0; added; rounds++) {
    if (rounds > iterationLimit) {
      iterationCapHit('context aliases');

      return true;
    }
    added = false;

    for (const node of nodes)
      if (
        ts.isVariableDeclaration(node) &&
        node.initializer &&
        !aliases.has(node) &&
        (ts.getCombinedNodeFlags(node) & ts.NodeFlags.Const) !== 0
      ) {
        const value = skipValueWrappers(node.initializer);
        const symbol = ts.isIdentifier(value) ? checker.getSymbolAtLocation(value) : undefined;

        if (symbol && symbols.has(symbol)) {
          aliases.add(node);
          const depth = (depths.get(symbol) ?? 0) + 1;

          // Past the depth assertion counting follows, a use through it would not be credited: unfollowed.
          if (depth >= ALIAS_DEPTH || !bind(node.name, depth)) return true;
          added = true;
        }
      }
  }

  return nodes.some((node) => {
    if (!ts.isIdentifier(node) || declarations.has(node) || inTypePosition(node)) return false;
    const symbol = resolve(node);

    if (!symbol || !symbols.has(symbol)) return false;

    if (ts.isShorthandPropertyAssignment(node.parent)) return true;
    let use: ts.Node = node;

    while (valueWrapper(use.parent)) use = use.parent;

    // The initializer of an alias, followed above (a `const`, also destructuring it); any other declaration is not.
    if (aliases.has(use.parent)) return false;
    let chain: ts.Node = use;

    while (ts.isPropertyAccessExpression(chain.parent) && chain.parent.expression === chain)
      chain = chain.parent;

    if (ts.isCallExpression(chain.parent) && chain.parent.expression === chain) return false;

    // `ctx instanceof Foo` hands the context to `Foo[Symbol.hasInstance]` (see `handedToHasInstance`).
    if (handedToHasInstance(chain, checker)) return true;

    // The context itself or a member read only as a value (`void ctx`, `typeof ctx`, `if (ctx)`, `t.name` in a
    // template): nothing goes anywhere.
    return !primitiveUse(chain);
  });
}

/**
 * Whether a value is the left of an `instanceof` whose right may be anything but a class of TypeScript's own default
 * library (`lib.*.d.ts`), so that the value is handed to its `Symbol.hasInstance`: a package's or a hand-written
 * `.d.ts`, or a class of the project or the test files, may declare one that does anything with it.
 */
function handedToHasInstance(node: ts.Node, checker: ts.TypeChecker): boolean {
  let operand: ts.Node = node;

  while (ts.isParenthesizedExpression(operand.parent)) operand = operand.parent;
  const check = operand.parent;

  if (
    !ts.isBinaryExpression(check) ||
    check.operatorToken.kind !== ts.SyntaxKind.InstanceOfKeyword ||
    check.left !== operand
  )
    return false;
  return !defaultLibraryClass(check.right, checker);
}

/**
 * Whether a function uses its context parameter in a way no context is traced through: a rest parameter or a rest
 * element, `arguments`, a computed member read, or the parameter (or a destructured member of it) handed to anything
 * but a local function's first argument, stored, returned, spread or assigned. Member reads (`t.assert.equal`), uses
 * that read nothing (`primitiveUse`) and forwarding to a local function (followed by `contextReach`) are followed.
 */
function contextEscapes(fn: ts.SignatureDeclaration, checker: ts.TypeChecker, index = 0): boolean {
  const parameter = fn.parameters[index];
  const body = (fn as ts.FunctionLikeDeclaration).body;

  if (readsArguments(fn)) return true;

  // A rest parameter at or before it takes the context with whatever else is handed.
  if (fn.parameters.slice(0, index + 1).some((each) => each.dotDotDotToken)) return true;

  if (!parameter || !body) return false;
  const names: ts.Identifier[] = [];
  const collect = (name: ts.BindingName): boolean => {
    if (ts.isIdentifier(name)) {
      names.push(name);

      return true;
    }

    return name.elements.every(
      (element) => ts.isOmittedExpression(element) || (!element.dotDotDotToken && collect(element.name)),
    );
  };

  if (!collect(parameter.name)) return true;
  const symbols = new Set(names.map((name) => checker.getSymbolAtLocation(name)));
  const reach = contextReach(fn.getSourceFile(), checker);

  return descendants(body).some((node) => {
    if (!ts.isIdentifier(node)) return false;

    if (ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node)
      return symbols.has(checker.getShorthandAssignmentValueSymbol(node.parent));

    if (!symbols.has(checker.getSymbolAtLocation(node))) return false;
    const parent = node.parent;

    if (ts.isPropertyAccessExpression(parent) && parent.expression === node) return false;

    // A member destructured from the context, called (`({ expect }) => expect(x)`).
    if (ts.isCallExpression(parent) && parent.expression === node) return false;

    if (primitiveUse(node)) return false;

    // `helper(t)`: followed when the helper is a local function `contextReach` tracks.
    if (ts.isCallExpression(parent) && parent.arguments[0] === node) {
      const callee = skipParens(parent.expression);
      const declaration = ts.isIdentifier(callee)
        ? checker.getSymbolAtLocation(callee)?.valueDeclaration
        : undefined;
      const target =
        declaration && ts.isFunctionDeclaration(declaration)
          ? declaration
          : declaration && ts.isVariableDeclaration(declaration) && declaration.initializer
            ? skipParens(declaration.initializer)
            : undefined;

      return !(target && (reach.real.has(target) || reach.fake.has(target) || reach.unknown.has(target)));
    }

    return true;
  });
}

/**
 * Whether the test itself sets a variable to a primitive right before an assertion reads it, so that nothing else can
 * have written it in between: the variable is a plain local of the file (see `plainLocalVariable`), the assertion is a
 * statement of the test's own block, and every statement before it, back to the one setting the variable, is a plain
 * assignment of a primitive literal to such a local (`hit = false;`), which runs no code. Any other statement may run
 * code (a call, a coercion, a getter of a global) or skip some, so the variable may have been written there.
 */
function overwrittenBefore(
  assertion: ts.CallExpression,
  read: ts.Identifier,
  symbol: ts.Symbol,
  body: ts.Node,
  checker: ts.TypeChecker,
): boolean {
  // Read first, as the subject (`expect(hit)`, `assert.equal(hit, …)`), by an assertion the statement starts with.
  const subject = assertion.arguments[0];

  if (
    !ts.isBlock(body) ||
    subject === undefined ||
    skipValueWrappers(subject) !== read ||
    !plainLocalVariable(read, checker)
  )
    return false;
  let chain: ts.Node = assertion;

  while (
    (ts.isPropertyAccessExpression(chain.parent) || ts.isCallExpression(chain.parent)) &&
    chain.parent.expression === chain
  )
    chain = chain.parent;
  const statement = chain.parent;

  if (!ts.isExpressionStatement(statement) || statement.parent !== body) return false;
  const index = body.statements.indexOf(statement);

  for (let at = index - 1; at >= 0; at--) {
    const earlier = body.statements[at] as ts.Statement;

    if (!ts.isExpressionStatement(earlier)) return false;
    const expression = skipParens(earlier.expression);

    if (
      !ts.isBinaryExpression(expression) ||
      expression.operatorToken.kind !== ts.SyntaxKind.EqualsToken ||
      !ts.isIdentifier(expression.left) ||
      !plainLocalVariable(expression.left, checker) ||
      !primitiveLiteral(expression.right)
    )
      return false;

    if (checker.getSymbolAtLocation(expression.left) === symbol) return true;
  }

  return false;
}

/**
 * Whether a name is a plain local of its file: declared there only, by `let`, `var` or a parameter, not ambiently (a
 * global such as `declare global { var hit }` or the DOM's `name` may be an accessor of the global object), in a file
 * without a `with` (which may make it a member of anything).
 */
function plainLocalVariable(name: ts.Identifier, checker: ts.TypeChecker): boolean {
  const source = name.getSourceFile();
  const declarations = checker.getSymbolAtLocation(name)?.declarations ?? [];

  return (
    declarations.length > 0 &&
    declarations.every(
      (declaration) =>
        declaration.getSourceFile() === source &&
        !ambientDeclaration(declaration) &&
        (ts.isVariableDeclaration(declaration) || ts.isParameter(declaration)) &&
        ts.isIdentifier(declaration.name),
    ) &&
    !descendants(source).some(ts.isWithStatement)
  );
}

/** Whether an expression is a literal of a primitive: a number, a string, `true`, `false` or `null`. */
function primitiveLiteral(expression: ts.Expression): boolean {
  const value = skipParens(expression);

  return (
    ts.isNumericLiteral(value) ||
    ts.isStringLiteral(value) ||
    ts.isNoSubstitutionTemplateLiteral(value) ||
    value.kind === ts.SyntaxKind.TrueKeyword ||
    value.kind === ts.SyntaxKind.FalseKeyword ||
    value.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isPrefixUnaryExpression(value) &&
      value.operator === ts.SyntaxKind.MinusToken &&
      ts.isNumericLiteral(value.operand))
  );
}

/**
 * Whether an assertion reads a variable that a closure handed to project code writes: the closure (or a local
 * function, constant or array/object holding it, up to two names away) appears in the arguments of a project call
 * of the test, and assigns the variable, updates it (`n++`), writes a member of it (`state.called = true`) or calls a
 * method of it (`calls.push(x)`). The project call may run the closure (`compose([mw])(ctx)`), which links the
 * assertion to it in a way not shown.
 */
function assertionReadsProjectSideEffect(
  assertions: readonly ts.CallExpression[],
  projectCalls: readonly Invocation[],
  body: ts.Node,
  checker: ts.TypeChecker,
  isProjectCall: (call: ts.CallExpression) => boolean,
): boolean {
  if (assertions.length === 0) return false;
  const read = new Set<ts.Symbol>();
  /** Where the assertions that read each variable start. */
  const readAt = new Map<ts.Symbol, number[]>();

  // Only what an assertion evaluates: `expect(() => hit)` never reads `hit`. Nor what the test itself has just set to
  // a primitive (`hit = false; expect(hit).toBe(false)`; see `overwrittenBefore`).
  for (const assertion of assertions)
    for (const value of comparedValues(assertion))
      for (const node of [value, ...descendants(value)])
        if (ts.isIdentifier(node) && runsWithin(node, value, assertion)) {
          const symbol = checker.getSymbolAtLocation(node);

          if (symbol && !overwrittenBefore(assertion, node, symbol, body, checker)) {
            read.add(symbol);
            readAt.set(symbol, [...(readAt.get(symbol) ?? []), assertion.getStart()]);
          }
        }

  if (read.size === 0) return false;
  const calls = new Set<ts.Node>(projectCalls);
  /**
   * The project call whose arguments hold a node: a call of the test, or one anywhere in the file
   * (`app.get('/stream', (c) => streamSSE(c, …))` in a `describe`, `stream.onAbort(() => …)`).
   */
  const handingCall = (node: ts.Node): ts.CallExpression | undefined => {
    for (
      let current: ts.Node = node;
      current.parent && !ts.isSourceFile(current.parent);
      current = current.parent
    ) {
      const parent = current.parent;

      if (
        ts.isCallExpression(parent) &&
        parent.arguments.includes(current as ts.Expression) &&
        (calls.has(parent) || isProjectCall(parent))
      )
        return parent;

      // Run and let go by a call of the standard library before the project gets anything (`[1].map(() => …)`): what
      // it is handed is that call's result, not the closure. Any other call may hand it on.
      if (
        ts.isCallExpression(parent) &&
        parent.arguments.includes(current as ts.Expression) &&
        consumes(parent)
      )
        return undefined;
    }

    return undefined;
  };
  /** A standard library call that runs the callbacks it is given and keeps none (`map`, `forEach`, `Array.from`). */
  const consumes = (call: ts.CallExpression): boolean => {
    const callee = skipParens(call.expression);

    if (!ts.isPropertyAccessExpression(callee) || !CONSUMING_METHODS.has(callee.name.text)) return false;
    const declarations = checker.getSymbolAtLocation(callee.name)?.declarations ?? [];

    return declarations.length > 0 && declarations.every((declaration) => defaultLibrary(declaration));
  };
  /**
   * Whether a closure the test itself hands on at `call` may write before an assertion reads it: the call comes before
   * one of them, or sits in a loop of the test, which may run it again before any of them.
   */
  const handedBeforeRead = (call: ts.CallExpression, symbol: ts.Symbol): boolean => {
    for (let current: ts.Node = call; current !== body && current.parent; current = current.parent)
      if (ts.isIterationStatement(current, false)) return true;
    const start = call.getStart();

    return (readAt.get(symbol) ?? []).some((at) => at > start);
  };
  const source = body.getSourceFile();
  const nameOf = (fn: ts.Node): ts.Identifier | undefined =>
    ts.isFunctionDeclaration(fn) && fn.name
      ? fn.name
      : ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name)
        ? fn.parent.name
        : undefined;
  /** Whether a name is used in what project calls are handed, directly or through a constant that holds it. */
  const handedByName = (
    name: ts.Identifier,
    depth: number,
    accept: (call: ts.CallExpression) => boolean = () => true,
  ): boolean => {
    const symbol = checker.getSymbolAtLocation(name);

    if (!symbol) return false;

    for (const node of descendants(source)) {
      // A name in a type (`ReturnType<typeof write>`) holds nothing at run time.
      if (
        !ts.isIdentifier(node) ||
        node === name ||
        inTypePosition(node) ||
        checker.getSymbolAtLocation(node) !== symbol
      )
        continue;

      const handing = handingCall(node);

      if (handing !== undefined && accept(handing)) return true;

      // `const middleware = [first, second]`, `const app = { onAbort: handler }`.
      if (depth < 2)
        for (
          let current: ts.Node = node.parent;
          current && !ts.isSourceFile(current);
          current = current.parent
        )
          if (ts.isVariableDeclaration(current)) {
            if (ts.isIdentifier(current.name) && handedByName(current.name, depth + 1, accept)) return true;
            break;
          }
    }

    return false;
  };
  /** The variable a node writes: an assignment's or update's target, a member written, or a method called on it (not on a primitive). */
  const written = (node: ts.Node): ts.Identifier | undefined => {
    let target: ts.Expression | undefined;

    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    )
      target = node.left;
    else if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
    )
      target = node.operand;
    else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(skipParens(node.expression))) {
      target = (skipParens(node.expression) as ts.PropertyAccessExpression).expression;

      // A method of a primitive (`hit.toUpperCase()`): a primitive cannot change, so nothing is written.
      if (primitiveType(checker.getTypeAtLocation(target))) return undefined;

      // Nor does a method of the standard library's collections that only reads (`values.includes(1)`), unless a
      // callback it is handed may be given the collection itself (`values.forEach((v, i, all) => all.push(x))`).
      if (
        readOnlyCollectionMethod(skipParens(node.expression) as ts.PropertyAccessExpression, checker) &&
        node.arguments.every(
          (argument) =>
            !callbackMayGetReceiver(
              argument,
              checker,
              CALLBACK_METHODS.has((skipParens(node.expression) as ts.PropertyAccessExpression).name.text),
            ),
        )
      )
        return undefined;
    }

    if (target === undefined) return undefined;
    let root = skipValueWrappers(target);

    // `(state as Ctx).called = true`: through casts at any step of the member chain, and what a method gives back
    // (`values.get('a').push(x)`), which may be part of it.
    while (
      ts.isPropertyAccessExpression(root) ||
      ts.isElementAccessExpression(root) ||
      ts.isCallExpression(root)
    )
      root = skipValueWrappers(root.expression);

    return ts.isIdentifier(root) ? root : undefined;
  };

  // Subtests of the test known not to run (`t.test(name, { skip: true }, fn)`) write nothing for it.
  const notRun = skippedSubtestBodies(body, checker).definite;
  /**
   * The uses of a function declared by name (a function declaration, or a variable holding a function) in the file,
   * each through any parentheses around it; undefined when it is not such a function, is exported, or the file has a
   * direct `eval` or a `with` (which may name it), so that it may run from anywhere.
   */
  const dynamicScope = descendants(source).some(
    (node) =>
      ts.isWithStatement(node) ||
      (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'eval'),
  );
  const namedFunctionUses = (fn: ts.Node): ts.Node[] | undefined => {
    const name = nameOf(fn);
    const declaration = ts.isFunctionDeclaration(fn) ? fn : fn.parent;

    if (dynamicScope || !name || !ts.isIdentifier(name)) return undefined;
    const holder = ts.isVariableDeclaration(declaration) ? declaration.parent.parent : declaration;

    if (
      ts.canHaveModifiers(holder) &&
      (ts.getModifiers(holder) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
    )
      return undefined;
    const symbol = checker.getSymbolAtLocation(name);

    if (symbol === undefined) return undefined;

    return descendants(source)
      .filter(
        (node) =>
          ts.isIdentifier(node) &&
          node !== name &&
          !inTypePosition(node) &&
          (ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
            ? checker.getShorthandAssignmentValueSymbol(node.parent)
            : checker.getSymbolAtLocation(node)) === symbol,
      )
      .map((reference) => {
        let use: ts.Node = reference;

        while (ts.isParenthesizedExpression(use.parent)) use = use.parent;

        return use;
      });
  };
  /** The hook a call registers (`beforeEach(fn)`), by the runner's name for it; undefined for any other call. */
  const hookOf = (call: ts.CallExpression): string | undefined => {
    const hook = runnerExport(skipParens(call.expression))?.name;

    return hook !== undefined && runner.hooks.has(hook) ? hook : undefined;
  };
  /**
   * Whether a hook registered by `call` runs for the analysed test before it: a setup hook of a suite that encloses
   * it; a teardown hook (`afterEach`) of an enclosing suite once an earlier test of it may have run, or one of a suite
   * that ended before the test (an earlier sibling suite's `afterAll`).
   */
  const hookRunsForTest = (call: ts.CallExpression, hook: string): boolean => {
    // The suite it is registered in: the callback of a `describe` written in place, or a function declared by name
    // that is used only as the callback of `describe` registrations (`describe('nested', suite)`), registered where
    // those are; anywhere else, the file.
    let suite: ts.Node | undefined = call.parent;
    let registrations: ts.CallExpression[] | undefined;

    for (; suite && !ts.isSourceFile(suite); suite = suite.parent) {
      if (isFunction(suite) && ts.isCallExpression(suite.parent) && describeRegistration(suite.parent)) {
        registrations = [suite.parent];
        break;
      }
      const uses = isFunctionLike(suite) ? namedFunctionUses(suite) : undefined;

      if (
        uses !== undefined &&
        uses.length > 0 &&
        uses.every(
          (use) => ts.isCallExpression(use.parent) && describeRegistration(use.parent)?.callback === use,
        )
      ) {
        registrations = uses.map((use) => use.parent as ts.CallExpression);
        break;
      }
    }
    const scope = registrations === undefined ? source : (suite as ts.Node);
    const encloses = ts.isSourceFile(scope) || contains(scope, body);

    if (runner.setup.has(hook)) return encloses;
    const start = body.parent.getStart();
    // A test registered in the scope before the analysed one. One known not to run (`it.skip`, `xit`, `it.todo`, in a
    // `describe.skip`) is no evidence; one skipped only on a condition (`skipIf(cond)`, `runIf(cond)`) may have run.
    const earlierTest = descendants(scope).some(
      (each) =>
        ts.isCallExpression(each) &&
        each.getEnd() < start &&
        testRegistration(each) !== undefined &&
        !surelyNotRun(each),
    );

    if (runner.afterEach.has(hook)) return encloses && earlierTest;

    // An `afterAll` of a suite registered, and so run to its end, before the test, once a test of it may have run.
    return (
      !encloses &&
      registrations !== undefined &&
      registrations.some((registration) => registration.getEnd() < start) &&
      descendants(scope).some(
        (each) => ts.isCallExpression(each) && testRegistration(each) !== undefined && !surelyNotRun(each),
      )
    );
  };
  /**
   * Whether a function declared by name runs for the analysed test, when every use of it is known: never used, it never
   * runs; named only as the callback of registrations (`test('writes', writer)`, `beforeEach(setup)`), it runs as those
   * tests, not the analysed one (whose own callback is its body), and as those hooks where they run for it (see
   * `hookRunsForTest`). Undefined when it is exported or used any other way (a call, a value handed on), so that it may
   * run anywhere.
   */
  const namedFunctionRuns = (fn: ts.Node): boolean | undefined => {
    const uses = namedFunctionUses(fn);

    if (uses === undefined) return undefined;
    let runs = false;

    for (const use of uses) {
      const call = use.parent;

      if (!ts.isCallExpression(call)) return undefined;

      if (testRegistration(call)?.callback === use) continue;
      const hook = hookOf(call);

      if (hook === undefined || !call.arguments.includes(use as ts.Expression)) return undefined;
      runs ||= hookRunsForTest(call, hook);
    }

    return runs;
  };
  /**
   * Whether code at a node can run for the analysed test: not inside another test's callback, nor inside a hook of a
   * suite that does not enclose the test, nor in a function declared by name that only those run; in the test itself,
   * its suites' hooks, or at module or suite level.
   */
  const runsForTest = (node: ts.Node): boolean => {
    if (notRun.some((fn) => contains(fn, node))) return false;

    for (let current: ts.Node = node.parent; current && !ts.isSourceFile(current); current = current.parent) {
      if (current === body.parent) return true;

      // A function declared by name whose every use is known runs where those uses run it (see `namedFunctionRuns`).
      const named = isFunctionLike(current) ? namedFunctionRuns(current) : undefined;

      if (named !== undefined) return named;

      if (!isFunction(current) || !ts.isCallExpression(current.parent)) continue;
      const call = current.parent;

      if (testRegistration(call) !== undefined) return false;
      const hook = hookOf(call);

      if (hook !== undefined) return hookRunsForTest(call, hook);
    }

    return true;
  };

  /**
   * Whether a closure handed on at `call` may write for the analysed test: the call can run for it (not in another
   * test, a skipped one, or a hook that does not run before it; see `runsForTest`), and, when the test itself makes it,
   * before an assertion reads what it writes.
   */
  const handedForTest = (call: ts.CallExpression, symbol: ts.Symbol): boolean =>
    runsForTest(call) && (!contains(body, call) || handedBeforeRead(call, symbol));

  for (const node of descendants(source)) {
    const target = written(node);
    const symbol = target && checker.getSymbolAtLocation(target);

    if (!symbol || !read.has(symbol) || !runsForTest(node)) continue;

    for (let current: ts.Node = node.parent; current && !ts.isSourceFile(current); current = current.parent) {
      if (!isFunctionLike(current)) continue;

      // Written by the test itself, not by a closure it hands on.
      if (current === body.parent) break;

      const handing = handingCall(current);

      // Handed on by the test itself: only when that can happen before an assertion reads what it writes.
      if (handing !== undefined) {
        if (handedForTest(handing, symbol)) return true;
        continue;
      }
      const name = nameOf(current);

      // Handed by name (`svc.run(writer)`): by the test itself, only when that can happen before a read.
      if (name && handedByName(name, 0, (call) => handedForTest(call, symbol))) return true;
    }
  }

  return false;
}

/**
 * Whether a value handed to a helper is a primitive (number, string, boolean, bigint, symbol or a literal of one),
 * whose methods are the standard library's: no class extends it, and no property of it can be replaced. An object,
 * builtin or not, may have its methods replaced or be an instance of a project subclass; `any` and `unknown` may be
 * anything.
 */
function builtinValue(argument: ts.Expression, checker: ts.TypeChecker): boolean {
  const primitive =
    ts.TypeFlags.NumberLike |
    ts.TypeFlags.StringLike |
    ts.TypeFlags.BooleanLike |
    ts.TypeFlags.BigIntLike |
    ts.TypeFlags.ESSymbolLike;
  const type = checker.getTypeAtLocation(argument);
  const primitiveType = (each: ts.Type): boolean =>
    each.isUnion() ? each.types.every(primitiveType) : (each.flags & primitive) !== 0;

  return !(type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) && primitiveType(type);
}

/** Operators that only read their operands as primitives: comparisons, arithmetic and bitwise operators. */
const PLAIN_OPERATORS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.PlusToken,
  ts.SyntaxKind.MinusToken,
  ts.SyntaxKind.AsteriskToken,
  ts.SyntaxKind.SlashToken,
  ts.SyntaxKind.PercentToken,
  ts.SyntaxKind.AsteriskAsteriskToken,
  ts.SyntaxKind.AmpersandToken,
  ts.SyntaxKind.BarToken,
  ts.SyntaxKind.CaretToken,
  ts.SyntaxKind.LessThanLessThanToken,
  ts.SyntaxKind.GreaterThanGreaterThanToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken,
  ts.SyntaxKind.InstanceOfKeyword,
  ts.SyntaxKind.InKeyword,
]);

/** Operators a value flows on through: `a || b`, `a ?? b`, the right of `a && b`. */
const FLOWING_OPERATORS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.CommaToken,
]);

/** A matcher call of an `expect(...)` chain (`expect(x).toBe(y)`, `expect(x).not.toEqual(y)`, `expect(x).to.equal(y)`). */
function matcherCall(call: ts.CallExpression): boolean {
  let current: ts.Expression = skipParens(call.expression);

  if (!ts.isPropertyAccessExpression(current) && !ts.isElementAccessExpression(current)) return false;

  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current))
    current = skipParens(current.expression);

  return ts.isCallExpression(current) && (isExpectCall(current) || matcherCall(current));
}

/** Matchers and assertions that compare by identity or test a value without reading its members. */
const IDENTITY_ASSERTIONS = new Set([
  'toBe',
  'toBeDefined',
  'toBeUndefined',
  'toBeNull',
  'toBeTruthy',
  'toBeFalsy',
  'toBeInstanceOf',
  'toBeTypeOf',
  'ok',
  'strictEqual',
  'notStrictEqual',
  'isOk',
  'isNotOk',
  'exist',
  'instanceOf',
  'instanceof',
  'true',
  'false',
  'null',
  'undefined',
]);
/** Assertions whose constructor argument is checked with `instanceof`, which runs its `Symbol.hasInstance`. */
const INSTANCE_ASSERTIONS = new Set(['toBeInstanceOf', 'instanceOf', 'instanceof', 'notInstanceOf']);
/** Chain words of `expect(...)` that change no comparison (`not`, chai's `to.be`); `deep`, `resolves` and the like do. */
const NEUTRAL_CHAIN_WORDS = new Set([
  'not',
  'to',
  'be',
  'is',
  'been',
  'that',
  'which',
  'and',
  'have',
  'has',
  'does',
]);

/**
 * Whether an assertion only compares what it is given by identity or tests it (`expect(o).toBe(x)`,
 * `expect(x).not.toBe(o)`, `assert.strictEqual(o, x)`, `assert.ok(o)`), never walking its members as a deep or
 * structural comparison does (`toEqual`, `toMatchObject`, `deepStrictEqual`, chai's `deep`), which runs getters. Chai's
 * `equal` compares with `===` unless `deep` is in the chain.
 */
function identityAssertion(call: ts.CallExpression): boolean {
  let expectCall: ts.Expression = call;

  while (!(ts.isCallExpression(expectCall) && isExpectCall(expectCall))) {
    const next: ts.Expression = ts.isCallExpression(expectCall)
      ? skipParens(expectCall.expression)
      : ts.isPropertyAccessExpression(expectCall) || ts.isElementAccessExpression(expectCall)
        ? skipParens(expectCall.expression)
        : expectCall;

    if (next === expectCall) break;
    expectCall = next;
  }

  if (ts.isCallExpression(expectCall) && isExpectCall(expectCall)) {
    const names = matcherNames(expectCall);
    const last = names[names.length - 1];

    return (
      last !== undefined &&
      (IDENTITY_ASSERTIONS.has(last) || last === 'equal' || last === 'equals') &&
      names.slice(0, -1).every((name) => NEUTRAL_CHAIN_WORDS.has(name)) &&
      // `expect(o).toBeInstanceOf(C)` hands `o` to `C[Symbol.hasInstance]`: plain only for a class of the standard
      // library.
      (!INSTANCE_ASSERTIONS.has(last) || defaultLibraryClass(lastMatcherCall(expectCall)?.arguments[0]))
    );
  }
  const resolved = nodeAssertCall(call);

  if (resolved !== undefined) return IDENTITY_ASSERTIONS.has(resolved.name);
  const callee = skipParens(call.expression);
  const name =
    ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)
      ? memberName(callee)
      : undefined;

  // `assert.instanceOf(o, C)` (chai): as `toBeInstanceOf`.
  return (
    name !== undefined &&
    IDENTITY_ASSERTIONS.has(name) &&
    (!INSTANCE_ASSERTIONS.has(name) || defaultLibraryClass(call.arguments[1]))
  );
}

/** The last call chained on `expect(…)`: the matcher call (`toBeInstanceOf(C)` in `expect(o).not.toBeInstanceOf(C)`). */
function lastMatcherCall(expectCall: ts.CallExpression): ts.CallExpression | undefined {
  let last: ts.CallExpression | undefined;

  for (let current: ts.Node = expectCall; ; ) {
    const parent = current.parent;

    if (
      (ts.isPropertyAccessExpression(parent) || ts.isCallExpression(parent)) &&
      parent.expression === current
    ) {
      if (ts.isCallExpression(parent)) last = parent;
      current = parent;
    } else return last;
  }
}

/**
 * Whether an expression names a class of TypeScript's own default library (`Error`, `Object`), whose
 * `Symbol.hasInstance` is the standard one; a package's or a hand-written `.d.ts`, or a class of the project or the
 * test files, may declare one that does anything with what it is handed.
 */
function defaultLibraryClass(
  expression: ts.Expression | undefined,
  checker: ts.TypeChecker | undefined = runnerChecker,
): boolean {
  const value = expression && skipValueWrappers(expression);
  const declarations =
    value && ts.isIdentifier(value) ? (checker?.getSymbolAtLocation(value)?.declarations ?? []) : [];

  return declarations.length > 0 && declarations.every((declaration) => defaultLibrary(declaration));
}

/**
 * Whether one use of a helper's parameter only reads it as a plain value: compared or tested without coercion (`===`,
 * `== null`, `typeof`, `!`, the left of `instanceof`), coerced when it is a primitive (arithmetic, `<`, a template), or
 * handed to an assertion that reads it without running it
 * (`expect(o).toBe(x)`, `expect(x).toEqual(o)`, `assert.equal(o, x)`). A value that flows on through `a || b` or
 * `c ? a : b` is judged where it goes. Anything else may run code of it: a call or `new` of it or a member of it, a
 * member read (a getter), destructuring, aliasing, storing, returning, spreading, iterating or awaiting it, and handing
 * it to any other call, including an assertion that runs what it is given (`assert.throws(o)`) or calls it as a
 * validator (`assert.throws(fn, o)`).
 */
function plainParameterUse(
  reference: ts.Identifier,
  given: ts.Type,
  checker: ts.TypeChecker,
  readable: boolean,
): boolean {
  let current: ts.Node = reference;
  // The type of what `current` holds, as the call hands it: a member read is a plain read of a data property of it.
  let type: ts.Type | undefined = given;
  // Whether what `current` holds is shown to be a plain object, whose members can be read without running a trap.
  let plain = readable;
  const primitive = () => type !== undefined && primitiveType(type);

  for (;;) {
    const parent: ts.Node | undefined = current.parent;

    if (!parent) return false;

    // `c.limit` with `limit` a data property of what the call hands (not a getter, which may run project code): the
    // value read is judged where it goes. A computed member (`c[key]`), a getter or an unknown type may run code.
    // Only on what is shown to be a plain object (`readable`): a Proxy's `get` trap runs on any read.
    if (
      (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
      parent.expression === current
    ) {
      // A member of a primitive (`c.limit.toFixed(0)`) is the standard library's.
      if (primitive()) return true;
      const name = memberName(parent);
      const property =
        name !== undefined && type !== undefined && plain ? checker.getPropertyOfType(type, name) : undefined;

      if (
        property === undefined ||
        property.flags & ts.SymbolFlags.Accessor ||
        (property.declarations ?? []).some((declaration) => ts.isAccessor(declaration))
      )
        return false;
      type = checker.getTypeOfSymbol(property);
      // The next read is plain only when this member is itself a plain object written in place (`{ nested: { … } }`),
      // never a Proxy or a value held elsewhere that it may hold (`o.nested.price`).
      const declaration = property.valueDeclaration;
      const initializer =
        declaration !== undefined &&
        (ts.isPropertyAssignment(declaration) || ts.isPropertyDeclaration(declaration)) &&
        declaration.initializer !== undefined
          ? skipValueWrappers(declaration.initializer)
          : undefined;
      plain =
        primitiveType(type) ||
        (initializer !== undefined &&
          (ts.isObjectLiteralExpression(initializer) ||
            ts.isArrayLiteralExpression(initializer) ||
            ts.isNewExpression(initializer)) &&
          plainObject(initializer, checker, 0));
      current = parent;
      continue;
    }

    if (valueWrapper(parent)) {
      current = parent;
      continue;
    }

    if (ts.isBinaryExpression(parent)) {
      const operator = parent.operatorToken.kind;

      // A test (`o && …`, `o, …`): an object is always truthy, so only a primitive flows on from the left.
      if (
        parent.left === current &&
        (operator === ts.SyntaxKind.AmpersandAmpersandToken || operator === ts.SyntaxKind.CommaToken)
      )
        return true;

      if (FLOWING_OPERATORS.has(operator)) {
        current = parent;
        continue;
      }

      // Written (`o = …`) rather than read.
      if (parent.left === current && operator === ts.SyntaxKind.EqualsToken) return true;
      // Compared without coercion: `===`, `!==`, `== null`, and the left of `instanceof` (the right's
      // `Symbol.hasInstance` may run code).
      const other = parent.left === current ? parent.right : parent.left;
      const nullish =
        other.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(other) && other.text === 'undefined');

      if (
        operator === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        operator === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
        ((operator === ts.SyntaxKind.EqualsEqualsToken ||
          operator === ts.SyntaxKind.ExclamationEqualsToken) &&
          nullish) ||
        (operator === ts.SyntaxKind.InstanceOfKeyword && parent.left === current)
      )
        return true;

      // Any other operator, compound assignments too, turns an object into a primitive through its `valueOf`,
      // `toString` or `Symbol.toPrimitive`, which may be project code: plain only on a primitive.
      return (
        primitive() &&
        (PLAIN_OPERATORS.has(operator) ||
          (parent.left === current &&
            operator >= ts.SyntaxKind.FirstCompoundAssignment &&
            operator <= ts.SyntaxKind.LastCompoundAssignment))
      );
    }

    if (ts.isConditionalExpression(parent)) {
      if (parent.condition === current) return true;
      current = parent;
      continue;
    }

    // `!o`, `typeof o`, `void o` and a bare `o;` read nothing of it; `+o`, `-o`, `~o`, `o++` coerce it.
    if (
      (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken) ||
      ts.isTypeOfExpression(parent) ||
      ts.isVoidExpression(parent) ||
      ts.isExpressionStatement(parent)
    )
      return true;

    if (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) return primitive();

    // A substitution of a template turns it into a string; a tag gets it as it is.
    if (ts.isTemplateSpan(parent)) return !ts.isTaggedTemplateExpression(parent.parent.parent) && primitive();

    if (
      (ts.isIfStatement(parent) || ts.isWhileStatement(parent) || ts.isDoStatement(parent)) &&
      parent.expression === current
    )
      return true;

    if (ts.isForStatement(parent) && parent.condition === current) return true;

    if (ts.isCallExpression(parent) && parent.arguments.some((argument) => argument === current)) {
      // A matcher compares its argument, except a predicate matcher, which runs it (`expect(x).to.satisfy(o)`,
      // `expect(x).toSatisfy(o)`; see `runsFunction`).
      if (matcherCall(parent)) {
        const callee = skipParens(parent.expression);
        // A computed matcher name (`expect(x)[name](o)`) may be one.
        const name =
          ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)
            ? memberName(callee)
            : undefined;

        if (name === undefined || PREDICATE_MATCHERS.has(name)) return false;

        // The constructor of `toBeInstanceOf(o)`: its `Symbol.hasInstance` runs.
        if (INSTANCE_ASSERTIONS.has(name)) return primitive();

        // A deep or structural comparison walks the members, so getters run: plain only on a primitive, or with an
        // identity matcher (`toBe`).
        return primitive() || identityAssertion(parent);
      }

      if (
        !(isExpectCall(parent) || isAssertCall(parent)) ||
        runCallbackArgument(parent) === current ||
        assertValidatorArgument(parent) === current
      )
        return false;
      const callee = skipParens(parent.expression);
      const method =
        ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)
          ? memberName(callee)
          : undefined;

      // `assert.instanceOf(value, o)` (chai): the constructor's `Symbol.hasInstance` runs.
      if (method !== undefined && INSTANCE_ASSERTIONS.has(method) && parent.arguments[1] === current)
        return primitive();

      return primitive() || identityAssertion(parent);
    }

    return false;
  }
}

/**
 * Whether evaluating a parameter default may run project code, whatever value it gives: a call in it of project code,
 * of a local function that reaches any, or of the standard library or a package handed a value that may be project
 * code (`n = svc.price(1)`); a tagged template; a member read of a value that may be project code, which may be a getter
 * (`n = svc.total`); and a coercion of one (`` `${svc}` ``, `svc + 1`, `+svc`).
 */
function defaultMayRunProject(initializer: ts.Expression, ctx: Ctx): boolean {
  const { checker } = ctx;
  const project = (value: ts.Expression) =>
    !primitiveType(checker.getTypeAtLocation(value)) && mayBeProjectValue(value, ctx, new Set());

  // A function written in it is only made, not run (`cb = () => svc.price(1)`), unless it is called right there
  // (`(() => svc.price(1))()`); whether the helper calls it is judged with its body.
  const deferred = (node: ts.Node) => {
    for (
      let child: ts.Node = node, current = node.parent;
      current !== initializer.parent;
      child = current, current = current.parent
    ) {
      // An instance field of a class written in it is set only when an instance is made (`class { n = svc.price(1) }`),
      // as `inertEvaluation` reads a class.
      if (
        ts.isPropertyDeclaration(current) &&
        current.initializer === child &&
        !(ts.getModifiers(current) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword)
      )
        return true;

      // A computed name (`[svc.key]() {}` in a class or object literal) is evaluated where it is written.
      if (!isFunctionBody(current) || (current as ts.SignatureDeclaration).name === child) continue;
      let callee: ts.Node = current;

      while (ts.isParenthesizedExpression(callee.parent)) callee = callee.parent;

      if (!(ts.isCallExpression(callee.parent) && callee.parent.expression === callee)) return true;
    }

    return false;
  };

  return [initializer, ...descendants(initializer)].some((node) => {
    if (deferred(node)) return false;

    if (ts.isTaggedTemplateExpression(node)) return true;

    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
      return !plainMemberRead(node, ctx) && project(node.expression);

    if (ts.isTemplateSpan(node)) return project(node.expression);

    if (ts.isBinaryExpression(node))
      return (
        !NON_COERCING_OPERATORS.has(node.operatorToken.kind) && (project(node.left) || project(node.right))
      );

    // `!` only tests a value; `+`, `-` and `~` turn it into a number.
    if (ts.isPrefixUnaryExpression(node))
      return node.operator !== ts.SyntaxKind.ExclamationToken && project(node.operand);

    if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return false;
    const callee = skipValueWrappers(node.expression);
    const kind = calleeKind(ts.isPropertyAccessExpression(callee) ? callee.name : callee, ctx);

    // A local function reaching no project code of its own, an external one or a package's runs project code only
    // through what it is handed (`run(() => svc.price(1))`, `pkg(svc)`).
    return (
      (kind !== 'external' && kind !== 'local') ||
      (ts.isPropertyAccessExpression(callee) && mayBeProjectValue(callee.expression, ctx, new Set())) ||
      (node.arguments ?? []).some((argument) =>
        mayBeProjectValue(ts.isSpreadElement(argument) ? argument.expression : argument, ctx, new Set()),
      )
    );
  });
}

/** Whether a node is a function whose body runs only when it is called: an arrow, a function, a method or an accessor. */
function isFunctionBody(node: ts.Node): boolean {
  return (
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  );
}

/** Operators that run no code of their operands: identity comparisons, short-circuits and the comma. */
const NON_COERCING_OPERATORS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.CommaToken,
  ts.SyntaxKind.EqualsToken,
]);

/**
 * Whether a default inside a destructured parameter may be used for a call: unless the argument is an object or array
 * literal holding, at that key or position, a value shown not to be `undefined`. A default deeper in the pattern, or
 * one for an argument that is not such a literal, may be.
 */
function patternDefaultUsed(
  element: ts.BindingElement,
  argument: ts.Expression | null | undefined,
  checker: ts.TypeChecker,
): boolean {
  const pattern = element.parent;
  const value = argument ? skipValueWrappers(argument) : undefined;

  if (value === undefined || !ts.isParameter(pattern.parent)) return true;

  if (ts.isObjectBindingPattern(pattern) && ts.isObjectLiteralExpression(value)) {
    const key = element.propertyName ?? element.name;

    if (!ts.isIdentifier(key) && !ts.isStringLiteral(key)) return true;
    // The last member that may stand for the key is the one that counts: a spread or a computed key may be any key,
    // and an accessor, a method or a shorthand is not a value shown here.
    const members = value.properties.filter((member) => {
      if (ts.isSpreadAssignment(member)) return true;
      const name = member.name;

      return (
        name === undefined ||
        ts.isComputedPropertyName(name) ||
        ((ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) &&
          name.text === key.text)
      );
    });
    const found = members[members.length - 1];

    if (found === undefined || !ts.isPropertyAssignment(found) || ts.isComputedPropertyName(found.name))
      return true;
    const given = found.initializer;

    return mayBeUndefined(given, checker);
  }

  if (ts.isArrayBindingPattern(pattern) && ts.isArrayLiteralExpression(value)) {
    const index = pattern.elements.indexOf(element);

    if (value.elements.slice(0, index + 1).some(ts.isSpreadElement)) return true;
    const given = value.elements[index];

    return given === undefined || ts.isOmittedExpression(given) || mayBeUndefined(given, checker);
  }

  return true;
}

/**
 * Whether a call hands a local helper a value that may be project code, to a parameter the helper may run code of
 * (`function checkObj(o) { o.price(1) }` called as `checkObj(svc)`): what that runs, the helper's analysis does not
 * resolve. A value may be project code unless it is shown not to be (see `mayBeProjectValue`); a parameter may run it
 * unless every use of it only reads it as a plain value (see `plainParameterUse`). A destructured parameter, a rest
 * parameter and `arguments` count as running what they get.
 */
function projectValueCalledThroughParameter(node: Invocation, body: ts.Node, ctx: Ctx): boolean {
  const fn = body.parent;

  if (!fn || !isFunctionLike(fn)) return false;
  const { checker } = ctx;
  const nodes = descendants(fn);
  // Its own `arguments` (an arrow has none: one in it is an outer function's).
  const ownArguments = readsArguments(fn);
  const mayRun = (parameter: ts.ParameterDeclaration, given: ts.Type, readable: boolean): boolean => {
    const name = parameter.name;

    if (!ts.isIdentifier(name)) return true;
    const symbol = checker.getSymbolAtLocation(name);

    if (symbol === undefined) return true;

    return nodes.some((each) => {
      if (!ts.isIdentifier(each) || each === name || each.text !== name.text) return false;
      const parent = each.parent;
      const referenced =
        ts.isShorthandPropertyAssignment(parent) && parent.name === each
          ? checker.getShorthandAssignmentValueSymbol(parent)
          : checker.getSymbolAtLocation(each);

      return (
        referenced === symbol && !inTypePosition(each) && !plainParameterUse(each, given, checker, readable)
      );
    });
  };
  const last = fn.parameters[fn.parameters.length - 1];
  const rest = last?.dotDotDotToken !== undefined ? fn.parameters.length - 1 : undefined;
  /** The parameters filling positions `from` up to `to` (exclusive; undefined: every later one). */
  const receiving = (from: number, to: number | undefined): ts.ParameterDeclaration[] => {
    const start = rest !== undefined ? Math.min(from, rest) : from;

    if (to === undefined) return fn.parameters.slice(start);

    return fn.parameters.slice(start, rest !== undefined ? Math.max(Math.min(to, rest), start + 1) : to);
  };
  // Where each argument lands at run time. A spread of known length (a tuple, or a `const` array literal without
  // spreads) moves the later arguments by that length; one of unknown length may hold any number of values, so every
  // later argument may land at or after the position it would have without it.
  let position = 0;
  // Only the arguments of a call are mapped; what `new`, a tagged template or a JSX element hands each parameter is not
  // known here, so every default of the helper may be used.
  let exact = ts.isCallExpression(node);

  // The value each runtime position gets, as far as known (`null`: something not known).
  const landed: (ts.Expression | null)[] = [];
  const fromArguments = (ts.isCallExpression(node) ? node.arguments : []).some((argument) => {
    const spread = ts.isSpreadElement(argument);
    const value = spread ? argument.expression : argument;
    const length = spread ? knownLength(value, checker) : 1;
    const from = position;
    const to = exact && length !== undefined ? position + length : undefined;

    // What lands at each position: the argument, an element of a spread, or not known.
    if (exact && !spread) landed[position] = value;
    else if (exact && length !== undefined) {
      const list = constArrayLiteral(value);

      for (let offset = 0; offset < length; offset++) {
        const element = ts.isArrayLiteralExpression(list) ? list.elements[offset] : undefined;
        landed[position + offset] =
          element && !ts.isSpreadElement(element) && !ts.isOmittedExpression(element) ? element : null;
      }
    }

    if (length === undefined) exact = false;
    else position += length;

    // Evaluating the argument may run project code itself (`check(svc.price)` with a getter, `check(+svc)`,
    // `check(await thenable)`), whatever the value it gives: unless it is shown inert, the call is opaque.
    if (!inertEvaluation(value, ctx)) return true;

    // A primitive (`const two = 2`) has only the methods of the standard library, which run no project code.
    if ((!spread && builtinValue(value, checker)) || !mayBeProjectValue(value, ctx, new Set())) return false;

    // Spreading anything but an array literal runs its iterator (`check(...svc)`), which may be project code.
    if (spread && !ts.isArrayLiteralExpression(constArrayLiteral(value))) return true;
    const given = checker.getTypeAtLocation(value);
    // A member read of it is plain only when it is shown to be a plain object, never a Proxy.
    const readable = !spread && plainObject(value, checker, 0) && descriptorsFixed(value, ctx);

    // A spread hands its elements, never the list itself.
    return (
      ownArguments ||
      receiving(from, to).some((parameter) =>
        mayRun(
          parameter,
          spread ? (checker.getIndexTypeOfType(given, ts.IndexKind.Number) ?? checker.getAnyType()) : given,
          readable,
        ),
      )
    );
  });

  if (fromArguments) return true;

  // A default inside a destructured parameter (`function check({ o = svc } = {})`, `([a = svc])`) is the value
  // whenever what is destructured lacks it, which is not known from the call: one that may be project code, or whose
  // evaluation may run some, may be what the helper uses.
  // Only one that may be used for this call (see `patternDefaultUsed`).
  const patternDefault = (initializer: ts.Expression, argument: ts.Expression | null | undefined) =>
    patternDefaultUsed(initializer.parent as ts.BindingElement, argument, checker) &&
    (!inertEvaluation(initializer, ctx) ||
      defaultMayRunProject(initializer, ctx) ||
      (!builtinValue(initializer, checker) && mayBeProjectValue(initializer, ctx, new Set())));

  // What is destructured: the argument, or the parameter's own default when the argument may be missing or `undefined`
  // (`function check({ n = svc.price(1) } = { n: 2 })` called `check()`); both when either may be.
  const destructured = (
    parameter: ts.ParameterDeclaration,
    index: number,
  ): (ts.Expression | null | undefined)[] => {
    const argument = index < position || exact ? landed[index] : null;

    if (argument === undefined) return [parameter.initializer];

    if (argument !== null && !mayBeUndefined(argument, checker)) return [argument];

    return parameter.initializer ? [argument, parameter.initializer] : [argument];
  };

  if (
    fn.parameters.some(
      (parameter, index) =>
        !ts.isIdentifier(parameter.name) &&
        patternDefaults(parameter.name).some((initializer) =>
          destructured(parameter, index).some((value) => patternDefault(initializer, value)),
        ),
    )
  )
    return true;

  // A default (`function check(o = svc)`) is the value when the argument is missing or may be `undefined`
  // (`check()`, `check(absent)`): judged as an argument would be.
  return fn.parameters.some((parameter, index) => {
    if (parameter.initializer === undefined || parameter.dotDotDotToken) return false;
    // After a spread of unknown length, any parameter may be missing; before it, what lands there decides.
    const argument = index < position || exact ? landed[index] : null;

    if (argument !== undefined && argument !== null && !mayBeUndefined(argument, checker)) return false;
    const value = parameter.initializer;

    if (!inertEvaluation(value, ctx) || defaultMayRunProject(value, ctx)) return true;

    if (builtinValue(value, checker) || !mayBeProjectValue(value, ctx, new Set())) return false;

    return ownArguments || mayRun(parameter, checker.getTypeAtLocation(value), false);
  });
}

/** The defaults written inside a binding pattern, at any depth (`{ o = svc, inner: [a = 1] }`). */
function patternDefaults(pattern: ts.BindingPattern): ts.Expression[] {
  return pattern.elements.flatMap((element) => {
    if (ts.isOmittedExpression(element)) return [];
    const nested = ts.isIdentifier(element.name) ? [] : patternDefaults(element.name);

    return element.initializer ? [element.initializer, ...nested] : nested;
  });
}

/** Whether an argument may be `undefined` (so that a parameter's default applies): its type allows it, or is not known. */
function mayBeUndefined(argument: ts.Expression, checker: ts.TypeChecker): boolean {
  if (ts.isSpreadElement(argument)) return true;
  const type = checker.getTypeAtLocation(argument);
  const allows = (each: ts.Type): boolean =>
    each.isUnion()
      ? each.types.some(allows)
      : (each.flags &
          (ts.TypeFlags.Undefined | ts.TypeFlags.Void | ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !==
        0;

  return allows(type);
}

/**
 * Whether evaluating an expression is shown to run no project code implicitly. Only syntax known to be inert counts:
 * literals, names, function literals (defined, not run), `(…)`, `as`, `satisfies` and `!`; member reads shown to be
 * plain (see `plainMemberRead`) or of values that are not project code; operators that coerce nothing (`===`, `!==`,
 * `&&`, `||`, `??`, `!`, `typeof`, `void`, `== null`, `c ? a : b`) or coerce only primitives or values that are not
 * project code; templates of such values; array and object literals of inert parts, spreading only values that are not
 * project code; `await` of a value that is not project code or of a native promise; and calls and `new`, which are
 * explicit and read as calls themselves (their callee and arguments must be inert, and a function of the standard
 * library or a package may be handed nothing that may be project code). Anything else may: a tagged template,
 * `yield`, `delete`, `in`, `instanceof` with a constructor that may be project code, a spread or coercion of a value
 * that may be project code, an assignment, or any syntax not listed.
 */
function inertEvaluation(expression: ts.Expression, ctx: Ctx): boolean {
  const { checker } = ctx;
  const notProject = (operand: ts.Expression) =>
    primitiveType(checker.getTypeAtLocation(operand)) || !mayBeProjectValue(operand, ctx, new Set());
  const nullish = (operand: ts.Expression) => {
    const value = skipValueWrappers(operand);

    return value.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(value) && value.text === 'undefined');
  };
  const inert = (node: ts.Expression): boolean => {
    const value = skipValueWrappers(node);

    if (
      ts.isLiteralExpression(value) ||
      ts.isNoSubstitutionTemplateLiteral(value) ||
      ts.isIdentifier(value) ||
      ts.isArrowFunction(value) ||
      ts.isFunctionExpression(value) ||
      value.kind === ts.SyntaxKind.TrueKeyword ||
      value.kind === ts.SyntaxKind.FalseKeyword ||
      value.kind === ts.SyntaxKind.NullKeyword ||
      value.kind === ts.SyntaxKind.ThisKeyword
    )
      return true;

    if (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value)) {
      if (!inert(value.expression)) return false;

      if (
        ts.isElementAccessExpression(value) &&
        !(inert(value.argumentExpression) && notProject(value.argumentExpression))
      )
        return false;

      return !mayBeProjectValue(value.expression, ctx, new Set()) || plainMemberRead(value, ctx);
    }

    if (ts.isPrefixUnaryExpression(value)) {
      if (value.operator === ts.SyntaxKind.PlusPlusToken || value.operator === ts.SyntaxKind.MinusMinusToken)
        return false;

      return (
        inert(value.operand) &&
        (value.operator === ts.SyntaxKind.ExclamationToken || notProject(value.operand))
      );
    }

    if (ts.isTypeOfExpression(value) || ts.isVoidExpression(value)) return inert(value.expression);

    if (ts.isBinaryExpression(value)) {
      const operator = value.operatorToken.kind;

      if (!inert(value.left) || !inert(value.right)) return false;

      if (
        operator === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        operator === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
        operator === ts.SyntaxKind.AmpersandAmpersandToken ||
        operator === ts.SyntaxKind.BarBarToken ||
        operator === ts.SyntaxKind.QuestionQuestionToken ||
        operator === ts.SyntaxKind.CommaToken
      )
        return true;

      if (
        (operator === ts.SyntaxKind.EqualsEqualsToken || operator === ts.SyntaxKind.ExclamationEqualsToken) &&
        (nullish(value.left) || nullish(value.right))
      )
        return true;

      // `instanceof` reads nothing of its left; its right's `Symbol.hasInstance` runs.
      if (operator === ts.SyntaxKind.InstanceOfKeyword) return notProject(value.right);

      // Comparisons and arithmetic: both turned into primitives. `in` and assignments are not inert.
      return (
        PLAIN_OPERATORS.has(operator) &&
        operator !== ts.SyntaxKind.InKeyword &&
        notProject(value.left) &&
        notProject(value.right)
      );
    }

    if (ts.isConditionalExpression(value))
      return inert(value.condition) && inert(value.whenTrue) && inert(value.whenFalse);

    if (ts.isTemplateExpression(value))
      return value.templateSpans.every((span) => inert(span.expression) && notProject(span.expression));

    const spreadInert = (operand: ts.Expression) =>
      inert(operand) && !mayBeProjectValue(operand, ctx, new Set());

    if (ts.isArrayLiteralExpression(value))
      return value.elements.every((element) =>
        ts.isOmittedExpression(element)
          ? true
          : ts.isSpreadElement(element)
            ? spreadInert(element.expression)
            : inert(element),
      );

    if (ts.isObjectLiteralExpression(value))
      return value.properties.every((property) => {
        if (property.name && ts.isComputedPropertyName(property.name))
          if (!(inert(property.name.expression) && notProject(property.name.expression))) return false;

        if (ts.isPropertyAssignment(property)) return inert(property.initializer);

        // A spread reads every property, getters included.
        if (ts.isSpreadAssignment(property)) return spreadInert(property.expression);

        // A shorthand reads a name; a method or accessor is defined, not run.
        return true;
      });

    // A class written in place runs, where it is written, only its `extends` clause, computed names, static field
    // initializers, static blocks and decorators; its constructor, methods and instance fields run later, if at all.
    if (ts.isClassExpression(value)) {
      if ((ts.getDecorators(value) ?? []).length > 0) return false;
      const heritage = (value.heritageClauses ?? []).flatMap((clause) =>
        clause.token === ts.SyntaxKind.ExtendsKeyword ? clause.types.map((type) => type.expression) : [],
      );

      return (
        heritage.every((base) => inert(base) && notProject(base)) &&
        value.members.every((member) => {
          if (ts.isClassStaticBlockDeclaration(member)) return false;

          if (ts.canHaveDecorators(member) && (ts.getDecorators(member) ?? []).length > 0) return false;

          if (member.name && ts.isComputedPropertyName(member.name))
            if (!(inert(member.name.expression) && notProject(member.name.expression))) return false;
          const isStatic = ts.canHaveModifiers(member)
            ? (ts.getModifiers(member) ?? []).some(
                (modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword,
              )
            : false;

          // A static field is set, its initializer run, where the class is: only what runs no call at all.
          if (ts.isPropertyDeclaration(member) && isStatic && member.initializer)
            return (
              inert(member.initializer) &&
              ![member.initializer, ...descendants(member.initializer)].some(
                (node) =>
                  ts.isCallExpression(node) ||
                  ts.isNewExpression(node) ||
                  ts.isTaggedTemplateExpression(node),
              )
            );

          return true;
        })
      );
    }

    if (ts.isAwaitExpression(value)) {
      if (!inert(value.expression)) return false;
      const symbol = checker.getTypeAtLocation(value.expression).getSymbol();
      // A native promise's `then` is the standard library's; any other thenable's may be project code.
      const native =
        symbol?.getName() === 'Promise' &&
        (symbol.declarations ?? []).some((declaration) => declaration.getSourceFile().isDeclarationFile);

      return native || notProject(value.expression);
    }

    // A call or `new` is explicit, and read as a call itself: what it reads and is handed must be inert. A function of
    // the standard library or a package may run what it is handed implicitly (`String(svc)`, `JSON.stringify(svc)`,
    // `Array.from(svcs)`), so it may be handed, or called on, nothing that may be project code.
    if (ts.isCallExpression(value) || ts.isNewExpression(value)) {
      const callee = skipValueWrappers(value.expression);
      const member =
        ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee) ? callee : undefined;
      const calleeInert = member
        ? inert(member.expression) &&
          (!ts.isElementAccessExpression(member) ||
            (inert(member.argumentExpression) && notProject(member.argumentExpression)))
        : inert(callee);
      const handed = [...(value.arguments ?? [])];

      if (
        !calleeInert ||
        !handed.every((argument) =>
          ts.isSpreadElement(argument) ? spreadInert(argument.expression) : inert(argument),
        )
      )
        return false;

      const kind = calleeKind(
        member ? (ts.isPropertyAccessExpression(member) ? member.name : member.argumentExpression) : callee,
        ctx,
      );

      // A project function: a call of it the inventory reads. A function of the test files: inert only when nothing
      // it does, through other local functions too, may reach project code.
      if (kind === 'project' || kind === 'local') return true;

      if (kind === 'impure') return false;

      // Not known (a parameter, a value): only when it is not project code itself.
      if (kind === 'unknown') return !mayBeProjectValue(callee, ctx, new Set());

      return [...handed, ...(member ? [member.expression] : [])].every((each) =>
        notProject(ts.isSpreadElement(each) ? each.expression : each),
      );
    }

    return false;
  };
  return inert(expression);
}

/**
 * What a called function is: `project` code; the standard library's or a package's (`external`, also a global not
 * declared at all); a function of the test files that reaches no project code (`local`) or may (`impure`, see
 * `localFunctionPure`); or `unknown` (a parameter, a value held somewhere).
 */
function calleeKind(name: ts.Node, ctx: Ctx): 'project' | 'external' | 'local' | 'impure' | 'unknown' {
  const { checker } = ctx;
  let symbol = checker.getSymbolAtLocation(name);

  try {
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  } catch {
    return 'unknown';
  }
  const declarations = symbol?.declarations ?? [];

  if (declarations.length === 0) return 'external';

  if (
    declarations.some((declaration) => ctx.projectSet.has(path.resolve(declaration.getSourceFile().fileName)))
  )
    return 'project';
  const external = (declaration: ts.Node) => {
    const file = declaration.getSourceFile();

    return file.isDeclarationFile || path.resolve(file.fileName).split(path.sep).includes('node_modules');
  };

  if (declarations.every(external)) return 'external';
  const functions = declarations.map(localFunctionOf);

  if (functions.some((fn) => fn === undefined)) return 'unknown';

  return functions.every((fn) => fn !== undefined && localFunctionPure(fn, ctx, 0, new Set()))
    ? 'local'
    : 'impure';
}

/** The function a declaration of the test files names: a function or method, or a variable or property holding one. */
function localFunctionOf(declaration: ts.Node): ts.FunctionLikeDeclaration | undefined {
  if (
    ts.isFunctionDeclaration(declaration) ||
    ts.isMethodDeclaration(declaration) ||
    ts.isFunctionExpression(declaration) ||
    ts.isArrowFunction(declaration)
  )
    return declaration;
  const initializer =
    (ts.isVariableDeclaration(declaration) ||
      ts.isPropertyAssignment(declaration) ||
      ts.isPropertyDeclaration(declaration)) &&
    declaration.initializer
      ? skipValueWrappers(declaration.initializer)
      : undefined;

  return initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))
    ? initializer
    : undefined;
}

/**
 * Whether a local function reaches no project code: no name in it, declared outside it, may stand for project code
 * (see `identifierMayBeProject`), and every local function it names is such a function too, followed up to
 * `ALIAS_DEPTH` deep. A cycle or a deeper chain is not shown pure.
 */
function localFunctionPure(
  fn: ts.FunctionLikeDeclaration,
  ctx: Ctx,
  depth: number,
  visiting: Set<ts.Node>,
): boolean {
  const { checker } = ctx;

  if (ctx.projectSet.has(path.resolve(fn.getSourceFile().fileName))) return false;
  const known = PURE_FUNCTIONS.get(fn);

  if (known !== undefined) return known;

  // A cycle, a chain too deep, or the work spent: not shown pure, and an answer that does not finish the analysis.
  if (depth > ALIAS_DEPTH || visiting.has(fn) || IN_PROGRESS.has(fn) || !spendWork()) {
    provisionalAnswers++;

    return false;
  }
  visiting.add(fn);
  IN_PROGRESS.add(fn);
  const before = provisionalAnswers;

  try {
    const pure = descendants(fn).every((each) => {
      if (!ts.isIdentifier(each) || inTypePosition(each)) return true;
      const parent = each.parent;

      if (
        (ts.isPropertyAccessExpression(parent) && parent.name === each) ||
        ((ts.isPropertyAssignment(parent) ||
          ts.isMethodDeclaration(parent) ||
          ts.isPropertyDeclaration(parent) ||
          ts.isGetAccessorDeclaration(parent) ||
          ts.isSetAccessorDeclaration(parent)) &&
          parent.name === each) ||
        (ts.isBindingElement(parent) && parent.propertyName === each) ||
        ts.isQualifiedName(parent)
      )
        return true;
      const symbol =
        ts.isShorthandPropertyAssignment(parent) && parent.name === each
          ? checker.getShorthandAssignmentValueSymbol(parent)
          : checker.getSymbolAtLocation(each);
      const declarations = symbol?.declarations ?? [];

      // Its own parameters, locals and name.
      if (
        declarations.length > 0 &&
        declarations.every(
          (declaration) => contains(fn, declaration) || declaration === fn || declaration === fn.parent,
        )
      )
        return true;
      const local = declarations.length === 1 ? localFunctionOf(declarations[0] as ts.Node) : undefined;

      // Another function of the test files: pure only if it is too.
      if (
        local !== undefined &&
        !local.getSourceFile().isDeclarationFile &&
        !ctx.projectSet.has(path.resolve(local.getSourceFile().fileName))
      )
        return localFunctionPure(local, ctx, depth + 1, visiting);

      return !identifierMayBeProject(each, ctx, new Set());
    });

    // Kept only when no answer within it stood in for an analysis not finished.
    if (provisionalAnswers === before) PURE_FUNCTIONS.set(fn, pure);

    return pure;
  } finally {
    visiting.delete(fn);
    IN_PROGRESS.delete(fn);
  }
}

/**
 * Local functions judged by `localFunctionPure` with an answer that does not rest on one not finished (a cycle, a
 * chain cut short, the work spent): the same function reached again, from anywhere, is not judged again. Nodes belong
 * to one program, so a node is a key for that program only.
 */
const PURE_FUNCTIONS = new WeakMap<ts.Node, boolean>();
/** How many answers stood in for an analysis not finished (see `PURE_FUNCTIONS`). */
let provisionalAnswers = 0;
/** Analyses `localFunctionPure` and `storesProjectValue` may still start under the outermost one in progress. */
let workLeft = 0;
const WORK_LIMIT = 20_000;

/** Takes one unit of the work shared by the analyses in progress, starting afresh at the outermost one. */
function spendWork(): boolean {
  if (IN_PROGRESS.size === 0) workLeft = WORK_LIMIT;

  return workLeft-- > 0;
}

/**
 * Whether a member read is a plain data read: of a module namespace or an enum, or of a declared data property (not an
 * accessor) of a value shown to be a plain object whose properties nothing can redefine (see `descriptorsFixed`).
 */
function plainMemberRead(
  access: ts.PropertyAccessExpression | ts.ElementAccessExpression,
  ctx: Ctx,
): boolean {
  const { checker } = ctx;
  const receiver = skipValueWrappers(access.expression);
  let holder = ts.isIdentifier(receiver) ? checker.getSymbolAtLocation(receiver) : undefined;

  try {
    if (holder && holder.flags & ts.SymbolFlags.Alias) holder = checker.getAliasedSymbol(holder);
  } catch {
    return false;
  }

  // `project.svc` with `project` a namespace import, `Alg.RS256` with `Alg` an enum: no code runs.
  if (holder && holder.flags & (ts.SymbolFlags.ValueModule | ts.SymbolFlags.Enum)) return true;
  const key = ts.isPropertyAccessExpression(access) ? access.name : access.argumentExpression;
  const property = checker.getSymbolAtLocation(key);

  return (
    property !== undefined &&
    !(property.flags & ts.SymbolFlags.Accessor) &&
    (property.declarations ?? []).length > 0 &&
    (property.declarations ?? []).every(
      (declaration) =>
        ts.isPropertyAssignment(declaration) ||
        ts.isShorthandPropertyAssignment(declaration) ||
        ts.isPropertyDeclaration(declaration),
    ) &&
    plainObject(receiver, checker, 0) &&
    descriptorsFixed(receiver, ctx)
  );
}

/**
 * Whether nothing can redefine the properties of a value or replace its prototype, so that its declared data properties
 * stay data properties: an object written inline, or a `const` of a test file holding one, in a file that defines no
 * property (`Object.defineProperty`, `__defineGetter__`, `setPrototypeOf`) and through which it never escapes (only
 * its members are used, or it is handed to local functions). A value declared in project code may be redefined there
 * or by anyone it is handed to, so it never is.
 */
function descriptorsFixed(expression: ts.Expression, ctx: Ctx): boolean {
  const { checker } = ctx;
  let value = skipValueWrappers(expression);

  while (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value))
    value = skipValueWrappers(value.expression);

  if (ts.isObjectLiteralExpression(value) || ts.isArrayLiteralExpression(value) || ts.isNewExpression(value))
    return !DESCRIPTOR_TEXT.test(value.getSourceFile().text);

  if (!ts.isIdentifier(value)) return false;
  let symbol = checker.getSymbolAtLocation(value);

  try {
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  } catch {
    return false;
  }
  const declaration = symbol?.valueDeclaration;

  if (!symbol || !declaration || !ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name))
    return false;
  const source = declaration.getSourceFile();
  const fileName = path.resolve(source.fileName);

  if (
    ctx.projectSet.has(fileName) ||
    source.isDeclarationFile ||
    fileName.split(path.sep).includes('node_modules') ||
    (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) === 0 ||
    DESCRIPTOR_TEXT.test(source.text)
  )
    return false;
  const name = declaration.name;

  return identifiersNamed(source, name.text).every((node) => {
    if (node === name) return true;

    if (
      (ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
        ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : checker.getSymbolAtLocation(node)) !== symbol
    )
      return true;
    let use: ts.Node = node;
    let member = false;

    // Through its members (`box.holder`), which hold objects of its own whose descriptors count as much.
    for (;;) {
      const parent = use.parent;

      if (valueWrapper(parent)) use = parent;
      else if (
        (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
        parent.expression === use
      ) {
        use = parent;
        member = true;
      } else break;
    }
    const parent = use.parent;

    // Handed to a function of the test files whose parameter it lands on hands it nowhere it may be redefined: not to
    // project code, a package or a call not known, nor aliased or stored (see `calleeMayStore`).
    if (ts.isCallExpression(parent) && parent.arguments.some((argument) => argument === use)) {
      const callee = skipParens(parent.expression);
      const target = ts.isIdentifier(callee)
        ? checker.getSymbolAtLocation(callee)?.valueDeclaration
        : undefined;
      const fn =
        target && ts.isVariableDeclaration(target) && target.initializer
          ? skipValueWrappers(target.initializer)
          : target;

      return (
        (member && primitiveType(checker.getTypeAtLocation(use))) ||
        (fn !== undefined &&
          isFunctionLike(fn) &&
          !ctx.projectSet.has(path.resolve(fn.getSourceFile().fileName)) &&
          !fn.getSourceFile().isDeclarationFile &&
          !DESCRIPTOR_TEXT.test(fn.getSourceFile().text) &&
          !calleeMayStore(parent, use as ts.Expression, ctx, new Set()))
      );
    }

    if (!member) return false;

    // A member read, written or called: a method of a primitive, or one of an object literal of the test files that
    // hands its `this` nowhere, called; a member written with what is not project code; a primitive read or a read
    // only as a value. One that is an object, handed to project code or a package (`svc.install(box.holder)`), aliased
    // or stored, written with what may be project code (`box.inner = svcInstance`, whose getters a later read runs), or
    // any other method called, may have its properties redefined there.
    return (
      (ts.isCallExpression(parent) &&
        parent.expression === use &&
        (ts.isPropertyAccessExpression(use) || ts.isElementAccessExpression(use)) &&
        (primitiveType(checker.getTypeAtLocation(use.expression)) || literalMethodKeepsThis(use, ctx))) ||
      (ts.isBinaryExpression(parent) && parent.left === use && writesNoProjectValue(parent, ctx)) ||
      primitiveType(checker.getTypeAtLocation(use)) ||
      (primitiveUse(use) && !handedToHasInstance(use, checker))
    );
  });
}

/**
 * Whether an expression is an assignment that writes no value that may be project code: one that gives a primitive
 * (`+=`, `-=` and the like), or one whose right side is a primitive or shown not to be project code
 * (`box.inner = { n: 1 }`). `=`, `??=`, `||=` and `&&=` of what may be project code (`box.inner = svcInstance`) may
 * put an object with getters where a later read takes the member for a plain data property.
 */
function writesNoProjectValue(assignment: ts.BinaryExpression, ctx: Ctx): boolean {
  const operator = assignment.operatorToken.kind;

  if (operator < ts.SyntaxKind.FirstAssignment || operator > ts.SyntaxKind.LastAssignment) return false;

  if (
    operator !== ts.SyntaxKind.EqualsToken &&
    operator !== ts.SyntaxKind.QuestionQuestionEqualsToken &&
    operator !== ts.SyntaxKind.BarBarEqualsToken &&
    operator !== ts.SyntaxKind.AmpersandAmpersandEqualsToken
  )
    return true;
  const value = assignment.right;

  return primitiveType(ctx.checker.getTypeAtLocation(value)) || !mayBeProjectValue(value, ctx, new Set());
}

/**
 * Whether a method called (`box.inner.wire()`) is a function written in an object literal of the test files that hands
 * its `this` nowhere: it reads `arguments` not, and uses `this` only to read a primitive member or write a member with
 * what is not project code.
 */
function literalMethodKeepsThis(
  access: ts.PropertyAccessExpression | ts.ElementAccessExpression,
  ctx: Ctx,
): boolean {
  const { checker } = ctx;
  const key = ts.isPropertyAccessExpression(access) ? access.name : access.argumentExpression;
  const declarations = checker.getSymbolAtLocation(key)?.declarations ?? [];

  return (
    declarations.length > 0 &&
    declarations.every((declaration) => {
      const fn = ts.isPropertyAssignment(declaration)
        ? skipValueWrappers(declaration.initializer)
        : ts.isMethodDeclaration(declaration)
          ? declaration
          : undefined;

      if (
        fn === undefined ||
        !(ts.isMethodDeclaration(fn) || ts.isFunctionExpression(fn)) ||
        !ts.isObjectLiteralExpression(declaration.parent) ||
        ctx.projectSet.has(path.resolve(fn.getSourceFile().fileName)) ||
        fn.getSourceFile().isDeclarationFile ||
        readsArguments(fn)
      )
        return false;

      return descendants(fn).every((node) => {
        if (node.kind !== ts.SyntaxKind.ThisKeyword) return true;

        // A `this` of a function nested in it is that function's own.
        if (findThisOwner(node) !== fn) return true;
        let use: ts.Node = node;

        while (valueWrapper(use.parent)) use = use.parent;
        const parent = use.parent;

        if (
          !(ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) ||
          parent.expression !== use
        )
          return false;
        const outer = parent.parent;

        return (
          (ts.isBinaryExpression(outer) && outer.left === parent && writesNoProjectValue(outer, ctx)) ||
          primitiveType(checker.getTypeAtLocation(parent))
        );
      });
    })
  );
}

/** The function whose `this` a `this` is: the nearest enclosing one that is not an arrow. */
function findThisOwner(node: ts.Node): ts.Node | undefined {
  return ts.findAncestor(
    node.parent,
    (ancestor) =>
      (isFunctionLike(ancestor) && !ts.isArrowFunction(ancestor)) ||
      ts.isGetAccessorDeclaration(ancestor) ||
      ts.isSetAccessorDeclaration(ancestor) ||
      ts.isConstructorDeclaration(ancestor) ||
      ts.isClassDeclaration(ancestor) ||
      ts.isClassExpression(ancestor),
  );
}

/** Text of a file that may define or redefine properties, or replace a prototype. */
const DESCRIPTOR_TEXT =
  /\b(?:defineProperty|defineProperties|__defineGetter__|__defineSetter__|setPrototypeOf|__proto__)\b/;

/**
 * Whether a value is shown to be a plain object, whose member reads run no trap: an object or array literal, `new` of a class
 * other than `Proxy`, or a `const` (also imported, or a member of an object literal) holding one.
 */
function plainObject(expression: ts.Expression, checker: ts.TypeChecker, depth: number): boolean {
  const value = skipValueWrappers(expression);

  if (depth > ALIAS_DEPTH) return false;

  if (ts.isObjectLiteralExpression(value) || ts.isArrayLiteralExpression(value)) return true;

  if (ts.isNewExpression(value)) {
    const callee = skipValueWrappers(value.expression);

    return ts.isIdentifier(callee) && callee.text !== 'Proxy' && proxyFree(callee, checker);
  }
  const named = ts.isPropertyAccessExpression(value)
    ? value.name
    : ts.isIdentifier(value)
      ? value
      : undefined;

  if (named === undefined) return false;
  let symbol = checker.getSymbolAtLocation(named);

  try {
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  } catch {
    return false;
  }
  const declaration = symbol?.valueDeclaration;

  if (declaration && ts.isPropertyAssignment(declaration))
    return plainObject(declaration.initializer, checker, depth + 1);

  return (
    declaration !== undefined &&
    ts.isVariableDeclaration(declaration) &&
    (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0 &&
    declaration.initializer !== undefined &&
    plainObject(declaration.initializer, checker, depth + 1)
  );
}

/**
 * Whether a class named in `new` is declared as a class (not the global `Proxy` under another name) whose constructors
 * return nothing (`return new Proxy(this, …)` would replace the instance) and that extends no other class.
 */
function proxyFree(callee: ts.Identifier, checker: ts.TypeChecker): boolean {
  let symbol = checker.getSymbolAtLocation(callee);

  try {
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  } catch {
    return false;
  }

  const declarations = symbol?.declarations ?? [];

  return (
    declarations.length > 0 &&
    declarations.every(
      (declaration) =>
        ts.isClassDeclaration(declaration) &&
        // A base class may return anything from its constructor.
        !declaration.heritageClauses?.some((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword) &&
        !descendants(declaration).some(
          (node) =>
            ts.isReturnStatement(node) &&
            node.expression !== undefined &&
            ts.findAncestor(node, (each) => ts.isFunctionLike(each))?.kind === ts.SyntaxKind.Constructor,
        ),
    )
  );
}

/** How many values a spread expands to: a tuple without optional or rest elements, or a `const` array literal of plain elements. */
function knownLength(expression: ts.Expression, checker: ts.TypeChecker): number | undefined {
  const list = constArrayLiteral(expression);

  if (ts.isArrayLiteralExpression(list))
    return list.elements.some((element) => ts.isSpreadElement(element)) ? undefined : list.elements.length;
  const type = checker.getTypeAtLocation(expression);

  if (!checker.isTupleType(type)) return undefined;
  const target = (type as ts.TupleTypeReference).target;

  return target.hasRestElement || target.minLength !== target.fixedLength ? undefined : target.fixedLength;
}

/**
 * Whether a value handed to a helper may be project code. It is not when it is shown not to be: a literal, a call's
 * result shown not to be (see `callResultMayBeProject`), a builtin or package value, or a local whose value is one of
 * those. Array and object literals are project code when an element or property may be; function literals, local
 * functions and classes when they name any.
 * `const` aliases, members (`project.svc`, `local.fn`), casts and `new` are followed back to their root. Anything
 * else, a parameter, `this`, or a name that does not resolve, may be.
 */
function mayBeProjectValue(expression: ts.Expression, ctx: Ctx, seen: Set<ts.Node>): boolean {
  const value = skipValueWrappers(expression);

  // A primitive-typed value (`AlgorithmTypes.RS256` of a string enum, `svc.price(1)`) runs no project code.
  if (primitiveType(ctx.checker.getTypeAtLocation(value))) return false;

  if (
    ts.isLiteralExpression(value) ||
    ts.isNoSubstitutionTemplateLiteral(value) ||
    ts.isTemplateExpression(value) ||
    ts.isPrefixUnaryExpression(value) ||
    ts.isTypeOfExpression(value) ||
    ts.isVoidExpression(value) ||
    value.kind === ts.SyntaxKind.TrueKeyword ||
    value.kind === ts.SyntaxKind.FalseKeyword ||
    value.kind === ts.SyntaxKind.NullKeyword
  )
    return false;

  if (ts.isCallExpression(value) || ts.isTaggedTemplateExpression(value))
    return callResultMayBeProject(value, ctx, seen);

  if (ts.isAwaitExpression(value))
    return (
      !primitiveType(ctx.checker.getTypeAtLocation(value)) && mayBeProjectValue(value.expression, ctx, seen)
    );

  if (ts.isArrayLiteralExpression(value))
    return value.elements.some(
      (element) =>
        !ts.isOmittedExpression(element) &&
        mayBeProjectValue(ts.isSpreadElement(element) ? element.expression : element, ctx, seen),
    );

  // An object literal: what its properties hold. A method or accessor is a function written there.
  if (ts.isObjectLiteralExpression(value))
    return value.properties.some((property) =>
      ts.isPropertyAssignment(property)
        ? mayBeProjectValue(property.initializer, ctx, seen) ||
          (ts.isComputedPropertyName(property.name) && mayBeProjectValue(property.name.expression, ctx, seen))
        : ts.isShorthandPropertyAssignment(property)
          ? identifierMayBeProject(property.name, ctx, seen)
          : ts.isSpreadAssignment(property)
            ? mayBeProjectValue(property.expression, ctx, seen)
            : namesProjectValue(property, ctx, seen),
    );

  // `new App()` is project code when the class is; `new Map([['k', svc]])` when anything it is handed is.
  if (ts.isNewExpression(value))
    return (
      mayBeProjectValue(value.expression, ctx, seen) ||
      (value.arguments ?? []).some((argument) =>
        mayBeProjectValue(ts.isSpreadElement(argument) ? argument.expression : argument, ctx, seen),
      )
    );

  if (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value))
    return mayBeProjectValue(value.expression, ctx, seen);

  if (ts.isConditionalExpression(value))
    return mayBeProjectValue(value.whenTrue, ctx, seen) || mayBeProjectValue(value.whenFalse, ctx, seen);

  if (ts.isBinaryExpression(value)) {
    const operator = value.operatorToken.kind;

    if (PLAIN_OPERATORS.has(operator)) return false;

    if (operator === ts.SyntaxKind.CommaToken) return mayBeProjectValue(value.right, ctx, seen);

    if (FLOWING_OPERATORS.has(operator))
      return mayBeProjectValue(value.left, ctx, seen) || mayBeProjectValue(value.right, ctx, seen);

    return true;
  }

  if (ts.isArrowFunction(value) || ts.isFunctionExpression(value) || ts.isClassExpression(value))
    return namesProjectValue(value, ctx, seen);

  if (ts.isIdentifier(value)) return identifierMayBeProject(value, ctx, seen);

  return true;
}

/** Whether a type holds only primitives: numbers, strings, booleans, bigints, symbols, `void`, `undefined`, `null`. */
function primitiveType(type: ts.Type): boolean {
  const primitive =
    ts.TypeFlags.NumberLike |
    ts.TypeFlags.StringLike |
    ts.TypeFlags.BooleanLike |
    ts.TypeFlags.BigIntLike |
    ts.TypeFlags.ESSymbolLike |
    ts.TypeFlags.Void |
    ts.TypeFlags.Undefined |
    ts.TypeFlags.Null;

  return type.isUnion() ? type.types.every(primitiveType) : (type.flags & primitive) !== 0;
}

/**
 * Whether what a call returns may be project code. A primitive result is not. Otherwise it depends on what is called:
 * a project function may return project code; a package or builtin function may only when it is handed any, as an
 * argument or the receiver (`Object.assign({}, svc)`, `[svc].map(…)`, `Array.from(svcs)`); a local function returns what
 * its return statements give (a generator, also what it yields), and may when one of them may or cannot be read.
 * Anything else may.
 */
function callResultMayBeProject(
  call: ts.CallExpression | ts.TaggedTemplateExpression,
  ctx: Ctx,
  seen: Set<ts.Node>,
): boolean {
  const { checker } = ctx;

  if (primitiveType(checker.getTypeAtLocation(call))) return false;
  const callee = skipValueWrappers(ts.isCallExpression(call) ? call.expression : call.tag);
  const handed = ts.isCallExpression(call)
    ? call.arguments.map((argument) => (ts.isSpreadElement(argument) ? argument.expression : argument))
    : ts.isTemplateExpression(call.template)
      ? call.template.templateSpans.map((span) => span.expression)
      : [];
  const forwardsProject = () =>
    handed.some((argument) => mayBeProjectValue(argument, ctx, seen)) ||
    ((ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) &&
      mayBeProjectValue(callee.expression, ctx, seen));
  const named = ts.isPropertyAccessExpression(callee)
    ? callee.name
    : ts.isElementAccessExpression(callee)
      ? callee.argumentExpression
      : callee;

  if (!ts.isIdentifier(named) && !ts.isPrivateIdentifier(named) && !ts.isStringLiteralLike(named))
    return true;
  let symbol = checker.getSymbolAtLocation(named);

  try {
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  } catch {
    return true;
  }
  const declarations = symbol?.declarations ?? [];

  if (declarations.length === 0) return true;

  return declarations.some((declaration) => {
    const file = declaration.getSourceFile();
    const fileName = path.resolve(file.fileName);

    if (ctx.projectSet.has(fileName)) return true;

    if (file.isDeclarationFile || fileName.split(path.sep).includes('node_modules')) return forwardsProject();
    const fn =
      ts.isVariableDeclaration(declaration) || ts.isPropertyAssignment(declaration)
        ? declaration.initializer && skipValueWrappers(declaration.initializer)
        : declaration;

    if (!fn || !isFunctionLike(fn) || !fn.body) return true;

    if (seen.has(fn)) return false;
    seen.add(fn);

    if (!ts.isBlock(fn.body)) return mayBeProjectValue(fn.body, ctx, seen);
    // What it returns, and, for a generator, what it yields (`yield svc`, `yield* services`).
    const values: ts.Expression[] = [];
    const visit = (node: ts.Node) => {
      if ((ts.isReturnStatement(node) || ts.isYieldExpression(node)) && node.expression)
        values.push(node.expression);

      if (!ts.isFunctionLike(node) && !ts.isClassLike(node)) ts.forEachChild(node, visit);
    };

    ts.forEachChild(fn.body, visit);

    return values.some((each) => mayBeProjectValue(each, ctx, seen));
  });
}

/**
 * Whether a parameter is filled in by the test runner: one of a callback written in a test, suite or hook registration
 * or a subtest (`test('x', (t) => …)`, `t.test('y', (t) => …)`), or of the function passed by name that is being read
 * as a test's callback.
 */
function runnerSuppliedParameter(declaration: ts.ParameterDeclaration, checker: ts.TypeChecker): boolean {
  const fn = declaration.parent;

  // A table row (`test.each([svc])('x', (row) => …)`) is the table's, not the runner's (see `tableRows`).
  if (contextCallback === fn)
    return contextCallbackIndex !== undefined && fn.parameters[contextCallbackIndex] === declaration;

  if (!isFunction(fn)) return false;
  const call = fn.parent;

  if (!ts.isCallExpression(call) || !call.arguments.some((argument) => argument === fn)) return false;
  const callee = skipParens(call.expression);

  if (testRegistration(call) !== undefined || describeRegistration(call) !== undefined) {
    const index = registrationContextIndex(call);

    return index !== undefined && fn.parameters[index] === declaration;
  }

  return (
    runner.hooks.has(runnerExport(callee)?.name ?? '') ||
    (ts.isPropertyAccessExpression(callee) &&
      callee.name.text === 'test' &&
      ts.isIdentifier(callee.expression) &&
      isTestContext(callee.expression, checker))
  );
}

/**
 * The table a parameter of a table registration's callback takes its rows from (`test.each([svc])`, `it.each`
 * with a template table, `describe.each`, Vitest's `test.for`): its arguments, or the values in a template table.
 * Undefined for any other parameter.
 */
function tableRows(declaration: ts.ParameterDeclaration): readonly ts.Expression[] | undefined {
  const fn = declaration.parent;
  const call = fn.parent;

  if (
    !isFunction(fn) ||
    !call ||
    !ts.isCallExpression(call) ||
    !call.arguments.some((argument) => argument === fn)
  )
    return undefined;

  if (testRegistration(call) === undefined && describeRegistration(call) === undefined) return undefined;
  const factory = skipParens(call.expression);

  if (ts.isCallExpression(factory)) return factory.arguments;

  if (ts.isTaggedTemplateExpression(factory))
    return ts.isTemplateExpression(factory.template)
      ? factory.template.templateSpans.map((span) => span.expression)
      : [];

  return undefined;
}

/** Whether a name may stand for project code (see `mayBeProjectValue`). */
function identifierMayBeProject(identifier: ts.Identifier, ctx: Ctx, seen: Set<ts.Node>): boolean {
  const { checker } = ctx;
  const parent = identifier.parent;

  // A primitive-typed name (`hash: string`, a string enum) runs no project code.
  if (primitiveType(checker.getTypeAtLocation(identifier))) return false;
  let symbol =
    ts.isShorthandPropertyAssignment(parent) && parent.name === identifier
      ? checker.getShorthandAssignmentValueSymbol(parent)
      : checker.getSymbolAtLocation(identifier);

  if (symbol === undefined) return identifier.text !== 'undefined';
  const imported = symbol.declarations?.[0];

  try {
    if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  } catch {
    return true;
  }
  const declarations = symbol.declarations ?? [];

  // An import that does not resolve: of a package when it names one (`node:assert`, `lodash`), which is not project
  // code; a relative import may be.
  if (declarations.length === 0) {
    const from = imported && ts.findAncestor(imported, ts.isImportDeclaration);

    if (from && ts.isStringLiteral(from.moduleSpecifier)) return /^[./]/.test(from.moduleSpecifier.text);

    return identifier.text !== 'undefined';
  }

  return declarations.some((declaration) => {
    const file = declaration.getSourceFile();
    const fileName = path.resolve(file.fileName);

    if (ctx.projectSet.has(fileName)) return true;

    // The standard library or a package: not project code.
    if (file.isDeclarationFile || fileName.split(path.sep).includes('node_modules')) return false;

    if (seen.has(declaration)) return false;
    seen.add(declaration);

    return boundValueMayBeProject(declaration) || storedThrough(declaration);
  });

  /**
   * Whether a binding of the test files may be given project code after it is bound, whatever it was bound to: a
   * member written, a method called with some, or escaping (see `storesProjectValue`). Any binding counts, a loop
   * variable, a parameter, a `catch` binding or a destructured name too; a function written in place is judged by
   * what it names.
   */
  function storedThrough(declaration: ts.Declaration): boolean {
    const name = ts.getNameOfDeclaration(declaration);

    if (!name || !ts.isIdentifier(name)) return false;

    if (
      !ts.isVariableDeclaration(declaration) &&
      !ts.isParameter(declaration) &&
      !ts.isBindingElement(declaration) &&
      !ts.isFunctionDeclaration(declaration) &&
      !ts.isClassDeclaration(declaration)
    )
      return false;
    // A primitive holds nothing. Neither does a row of a table of primitives (`test.each(['a'])('%s', (s) => …)`); a rest
    // parameter is an array all the same. A function is an object members can be put in too.
    if (primitiveType(checker.getTypeAtLocation(name))) return false;
    const rows =
      ts.isParameter(declaration) && !declaration.dotDotDotToken ? tableRows(declaration) : undefined;

    if (rows?.every((row) => tableOfPrimitives(row, checker))) return false;

    return storesProjectValue(name, ctx, seen);
  }

  /** Whether what a binding of the test files is bound to may be project code. */
  function boundValueMayBeProject(declaration: ts.Declaration): boolean {
    // A property the code adds to it (`plain.n = 1` on a function, which TypeScript records as a declaration of it): a
    // write followed with the binding itself (see `storedThrough`), not a binding of its own.
    if (
      ts.isIdentifier(declaration) ||
      ts.isPropertyAccessExpression(declaration) ||
      ts.isElementAccessExpression(declaration) ||
      ts.isBinaryExpression(declaration)
    )
      return false;

    // What the runner hands a test, suite or hook callback (a context, `done`): not project code. How a context is
    // used is judged by the context rules (see `handsContextToMixedCallback`).
    if (ts.isParameter(declaration)) {
      if (runnerSuppliedParameter(declaration, checker)) return false;
      // A row of a table written in place: project code when anything in the table may be.
      const rows = tableRows(declaration);

      return rows === undefined || rows.some((row) => mayBeProjectValue(row, ctx, seen));
    }

    if (ts.isVariableDeclaration(declaration)) {
      const constant =
        ts.isVariableDeclarationList(declaration.parent) &&
        (declaration.parent.flags & ts.NodeFlags.Const) !== 0;

      // `for (const tc of cases)`: an element of what is iterated, which is project code only if that may be.
      const loop = declaration.parent.parent;

      if (
        ts.isForOfStatement(loop) &&
        loop.initializer === declaration.parent &&
        (constant || neverReassigned(declaration, checker))
      )
        return mayBeProjectValue(loop.expression, ctx, seen);

      if (!declaration.initializer || !(constant || neverReassigned(declaration, checker))) return true;

      // What it may be given later is followed for every binding (see `storedThrough`).
      return mayBeProjectValue(declaration.initializer, ctx, seen);
    }

    if (ts.isFunctionDeclaration(declaration) || ts.isClassDeclaration(declaration))
      return namesProjectValue(declaration, ctx, seen);

    return !ts.isEnumDeclaration(declaration);
  }
}

/** Whether a table holds only primitives: an array literal of primitive-typed values, or a primitive itself. */
function tableOfPrimitives(table: ts.Expression, checker: ts.TypeChecker): boolean {
  const value = skipValueWrappers(table);

  if (ts.isArrayLiteralExpression(value))
    return value.elements.every(
      (element) => !ts.isSpreadElement(element) && primitiveType(checker.getTypeAtLocation(element)),
    );

  return primitiveType(checker.getTypeAtLocation(value));
}

/**
 * Whether a local container may be given project code after it is made. Every use of its name counts as one through
 * which it may (it escapes) except the uses shown safe:
 * 1. a write of a member of it, one level down, of a value that is not project code (`holder.n = 1`; also by a
 *    `for…of` loop), and the name itself written again;
 * 2. a method of it or of a member called with no project code (`holder.push(1)`);
 * 3. a member read that gives a primitive, or a read of it or a member only as a value (`holder.n + 1`,
 *    `typeof holder.x`, `if (holder)`);
 * 4. it handed itself to a call that copies or only reads it (`JSON.stringify`, `String`, `Number`, `Object.keys`,
 *    `Array.isArray`, `structuredClone`, an assertion), or to a local function whose parameter is shown not to store
 *    project code in it (see `calleeMayStore`), or put in a literal handed straight to such a call (`new Request(url,
 *    { body })`, see `literalHandedToLibrary`);
 * 5. a name in a type.
 * Anything else (an alias, a return, a literal, a spread, a member that is an object handed on, a call of project code
 * or of a package) may give it project code that is not followed.
 */
function storesProjectValue(
  name: ts.Identifier,
  ctx: Ctx,
  seen: Set<ts.Node>,
  // The type of the container itself, when `name` is a parameter it is handed to.
  held?: ts.Type,
): boolean {
  const symbol = ctx.checker.getSymbolAtLocation(name);

  if (symbol === undefined) return true;

  // Judged again while it is being judged (through a local function it is named in, or a loop over itself), or the
  // work spent: not shown to store nothing.
  if (IN_PROGRESS.has(symbol) || !spendWork()) {
    provisionalAnswers++;

    return true;
  }
  IN_PROGRESS.add(symbol);

  try {
    return containerUsesStore(name, ctx, seen, held);
  } finally {
    IN_PROGRESS.delete(symbol);
  }
}

/**
 * Analyses in progress, shared by every path that may lead back into them (a local function judged pure through a
 * container it names, judged through a call of the function): one entered again is not shown safe, rather than
 * followed without end. The analysis is synchronous, so a set for the module is enough.
 */
const IN_PROGRESS = new Set<ts.Node | ts.Symbol>();

function containerUsesStore(name: ts.Identifier, ctx: Ctx, seen: Set<ts.Node>, held?: ts.Type): boolean {
  const { checker } = ctx;
  const symbol = checker.getSymbolAtLocation(name);

  if (symbol === undefined) return true;

  return identifiersNamed(name.getSourceFile(), name.text).some((node) => {
    if (node === name || inTypePosition(node)) return false;

    // A shorthand (`{ holder }`) stands for the variable, not the property.
    if (valueSymbolAt(node, checker) !== symbol) return false;
    let chain: ts.Node = node;
    let depth = 0;

    for (;;) {
      const parent = chain.parent;

      if (valueWrapper(parent)) chain = parent;
      else if (
        (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
        parent.expression === chain
      ) {
        chain = parent;
        depth++;
      } else break;
    }
    const parent = chain.parent;
    const assignment =
      ts.isBinaryExpression(parent) &&
      parent.left === chain &&
      parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
    const handed = (call: ts.CallExpression | ts.NewExpression) =>
      (call.arguments ?? []).some(
        (argument) =>
          argument !== chain &&
          mayBeProjectValue(ts.isSpreadElement(argument) ? argument.expression : argument, ctx, seen),
      );
    // The arguments of an assertion but the container, also those of the matchers chained on `expect(…)`.
    const assertionCallbacks = (call: ts.CallExpression, held: ts.Node = chain) => {
      const found = call.arguments.filter((argument) => argument !== held);
      let outer: ts.Node = call;

      while (
        (ts.isPropertyAccessExpression(outer.parent) && outer.parent.expression === outer) ||
        (ts.isCallExpression(outer.parent) && outer.parent.expression === outer) ||
        valueWrapper(outer.parent)
      ) {
        outer = outer.parent;

        if (ts.isCallExpression(outer)) found.push(...outer.arguments);
      }

      return found;
    };
    // Whether a value may be a function: written in place, typed callable, or of a type not known.
    const mayRun = (value: ts.Expression) => {
      const type = checker.getTypeAtLocation(value);

      return (
        isFunctionLike(skipValueWrappers(value)) ||
        (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0 ||
        type.getCallSignatures().length > 0
      );
    };
    // Whether the result of a call is used as more than a primitive: not dropped (an expression statement), not of a
    // primitive type, and not read only as a value (`holder.get('a') === 1`, `if (holder.has(k))`).
    const resultKept = (call: ts.CallExpression) => {
      let outer: ts.Node = call;

      while (valueWrapper(outer.parent)) outer = outer.parent;

      if (
        primitiveType(checker.getTypeAtLocation(call)) ||
        (primitiveUse(outer) && !handedToHasInstance(outer, checker))
      )
        return false;
      const user = outer.parent;

      // Or only read by an assertion (`expect(holder.get(k)).toBe(1)`).
      return !(
        ts.isCallExpression(user) &&
        user.arguments.some((argument) => argument === outer) &&
        (isExpectCall(user) || isAssertCall(user)) &&
        !assertionCallbacks(user, outer).some(mayRun)
      );
    };
    const argumentOf = (call: ts.Node): call is ts.CallExpression =>
      ts.isCallExpression(call) && call.arguments.some((argument) => argument === chain);
    // Handed to a call that does not keep it: an assertion, a copying call of the standard library, or a local
    // function whose parameter is shown not to store project code in it.
    const handedOn = (call: ts.CallExpression) => {
      if (handed(call)) return true;

      // An assertion only reads it, unless it is also handed a callback that may be run with it
      // (`expect(holder).toSatisfy((h) => { h.svc = svc; return true; })`).
      if (isExpectCall(call) || isAssertCall(call) || matcherCall(call))
        return assertionCallbacks(call).some(mayRun);
      const callee = skipValueWrappers(call.expression);
      const kind = calleeKind(ts.isPropertyAccessExpression(callee) ? callee.name : callee, ctx);

      // `Object.assign(holder, { n: 1 })` writes only what it is handed, and gives the container back: kept only when
      // that is not used.
      if (
        call.arguments[0] === chain &&
        ts.isExpressionStatement(call.parent) &&
        standardCall(call, 'Object.assign', checker)
      )
        return false;

      if (kind === 'external') return !copyingCall(call, checker) || callbackMayKeep(call, chain, ctx, seen);

      if (kind === 'local' || kind === 'impure')
        return calleeMayStore(call, chain as ts.Expression, ctx, seen);

      return true;
    };

    if (depth === 0) {
      // The name itself written again: what it then holds is judged with its binding.
      if (assignment && (parent as ts.BinaryExpression).operatorToken.kind === ts.SyntaxKind.EqualsToken)
        return false;

      // Read only as a value (`if (holder)`, `typeof holder`), not handed to a `Symbol.hasInstance` that is not the
      // standard library's (`holder instanceof Foo`).
      if (primitiveUse(chain) && !handedToHasInstance(chain, checker)) return false;

      // Called itself: a function or class written here keeps what it is called with only through writes to its name,
      // which are uses judged here too; any other (`done()`) only when called with nothing that may be project code.
      if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression === chain)
        return (
          !(ts.isFunctionDeclaration(name.parent) || ts.isClassDeclaration(name.parent)) &&
          (handed(parent) || (ts.isCallExpression(parent) && resultKept(parent)))
        );

      // Iterated by a loop binding each element to a name (`for (const tc of cases)`): what is written through
      // those names is what is written to its elements.
      if (ts.isForOfStatement(parent) && parent.expression === chain) {
        const list = parent.initializer;
        const names = ts.isVariableDeclarationList(list)
          ? list.declarations.flatMap((declaration) =>
              ts.isIdentifier(declaration.name)
                ? [declaration.name]
                : declaration.name.elements.flatMap((element) =>
                    !ts.isOmittedExpression(element) && ts.isIdentifier(element.name)
                      ? [element.name]
                      : [undefined],
                  ),
            )
          : [undefined];

        return names.some((each) => each === undefined || storesProjectValue(each, ctx, seen));
      }

      // Handed itself to a call.
      if (argumentOf(parent)) return handedOn(parent);

      // Spread into a call or a literal, of only primitives (`first(...pair, svc)`).
      if (ts.isSpreadElement(parent) || ts.isSpreadAssignment(parent))
        return (
          !(ts.isCallExpression(parent.parent) || ts.isArrayLiteralExpression(parent.parent)) ||
          !spreadsPrimitives(checker.getTypeAtLocation(chain), checker)
        );

      // Put in a literal handed straight to a copying call (`new Request(url, { body })`).
      if (
        (ts.isPropertyAssignment(parent) && parent.initializer === chain) ||
        ts.isShorthandPropertyAssignment(parent) ||
        ts.isArrayLiteralExpression(parent)
      )
        return !literalHandedToLibrary(parent, ctx, seen, held ?? checker.getTypeAtLocation(node), chain);

      return true;
    }

    // A member written, one level down, with what is not project code.
    if (assignment) return depth > 1 || mayBeProjectValue((parent as ts.BinaryExpression).right, ctx, seen);

    // `for (holder.svc of [svc])`: each element written to the member (a `for…in` writes keys, strings).
    if ((ts.isForOfStatement(parent) || ts.isForInStatement(parent)) && parent.initializer === chain)
      return depth > 1 || (ts.isForOfStatement(parent) && mayBeProjectValue(parent.expression, ctx, seen));

    // A method of it, or of a member, called with nothing that may be project code, whose result is not kept: what it
    // gives back may be part of the container (`calls.get('a').push(svc)`, `const inner = holder.get(k)`).
    if (ts.isCallExpression(parent) && parent.expression === chain)
      return handed(parent) || resultKept(parent);

    // A member handed to a call that does not keep it (`check(holder.n)`), the same as the container.
    if (argumentOf(parent)) return handedOn(parent);

    // A member read that gives a primitive, or read only as a value.
    if (
      primitiveType(checker.getTypeAtLocation(chain)) ||
      (primitiveUse(chain) && !handedToHasInstance(chain, checker))
    )
      return false;

    // A member that is an object, handed on, aliased, spread or put anywhere: it may be shared with the container.
    return true;
  });
}

/** Whether a call is one of the standard library's that copies or only reads its arguments (see `COPYING_CALLS`). */
function copyingCall(call: ts.CallExpression, checker: ts.TypeChecker): boolean {
  return [...COPYING_CALLS].some((name) => standardCall(call, name, checker));
}

/**
 * Whether a copying call is handed, besides the container, a callback it runs with what it copies (`JSON.stringify`'s
 * replacer gets every value, the container's members included, and the holder as `this`), which may keep any of it: one
 * not written in place or naming a local function, one using `this` or `arguments`, or one with a parameter that may
 * store what it gets (see `storesProjectValue`).
 */
function callbackMayKeep(call: ts.CallExpression, container: ts.Node, ctx: Ctx, seen: Set<ts.Node>): boolean {
  const { checker } = ctx;

  return call.arguments.some((argument) => {
    if (argument === container || contains(argument, container)) return false;
    const value = skipValueWrappers(argument);
    const declaration = ts.isIdentifier(value)
      ? checker.getSymbolAtLocation(value)?.valueDeclaration
      : undefined;
    const fn = isFunctionLike(value)
      ? value
      : declaration && ts.isVariableDeclaration(declaration) && declaration.initializer
        ? skipValueWrappers(declaration.initializer)
        : declaration;

    if (fn === undefined || !isFunctionLike(fn)) return mayBeCallable(checker.getTypeAtLocation(value));

    if (
      fn.getSourceFile().isDeclarationFile ||
      ctx.projectSet.has(path.resolve(fn.getSourceFile().fileName)) ||
      readsArguments(fn) ||
      (!ts.isArrowFunction(fn) && descendants(fn).some((node) => node.kind === ts.SyntaxKind.ThisKeyword))
    )
      return true;

    // What it gives back is only copied by the call (`(key, value) => value`); any other use is judged as a container's.
    const onlyGivenBack = (name: ts.Identifier) => {
      const symbol = checker.getSymbolAtLocation(name);

      return identifiersNamed(name.getSourceFile(), name.text).every((node) => {
        if (node === name || !contains(fn, node) || checker.getSymbolAtLocation(node) !== symbol) return true;
        let use: ts.Node = node;

        while (
          valueWrapper(use.parent) ||
          (ts.isConditionalExpression(use.parent) && use.parent.condition !== use)
        )
          use = use.parent;

        return (
          (use.parent === fn && ts.isArrowFunction(fn) && fn.body === use) ||
          (ts.isReturnStatement(use.parent) && findFunction(use.parent) === fn) ||
          (primitiveUse(node) && !handedToHasInstance(node, checker))
        );
      });
    };

    return fn.parameters.some(
      (parameter) =>
        parameter.dotDotDotToken !== undefined ||
        !ts.isIdentifier(parameter.name) ||
        (!onlyGivenBack(parameter.name) && storesProjectValue(parameter.name, ctx, seen)),
    );
  });
}

/** The function a node is directly in. */
function findFunction(node: ts.Node): ts.Node | undefined {
  return ts.findAncestor(
    node.parent,
    (ancestor) => isFunctionLike(ancestor) || ts.isConstructorDeclaration(ancestor),
  );
}

/** Whether a call is of a given function of the standard library (`JSON.stringify`), not of one named alike. */
function standardCall(call: ts.CallExpression, name: string, checker: ts.TypeChecker): boolean {
  const callee = skipValueWrappers(call.expression);
  const qualified =
    ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
      ? `${callee.expression.text}.${callee.name.text}`
      : ts.isIdentifier(callee)
        ? callee.text
        : undefined;

  if (qualified !== name) return false;
  const declarations = checker.getSymbolAtLocation(
    ts.isPropertyAccessExpression(callee) ? callee.name : callee,
  )?.declarations;

  return declarations !== undefined && declarations.length > 0 && declarations.every(defaultLibrary);
}

/** Whether a value of a type may be a function: one with call signatures, or of a type not known. */
function mayBeCallable(type: ts.Type): boolean {
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter)) return true;

  if (type.isUnionOrIntersection()) return type.types.some(mayBeCallable);

  return type.getCallSignatures().length > 0;
}

/** Whether spreading a value of a type gives only primitives (`...[1, 2]`, a `number[]`). */
function spreadsPrimitives(type: ts.Type, checker: ts.TypeChecker): boolean {
  if (!checker.isArrayType(type) && !checker.isTupleType(type)) return false;
  const element = checker.getIndexTypeOfType(type, ts.IndexKind.Number);

  return element !== undefined && primitiveType(element);
}

/**
 * Whether the literal holding a node (the outermost of nested object and array literals) is an argument of a call or
 * `new` of the standard library or a package, handed no project code otherwise, and holds nothing that call may run
 * with the container in reach (see `inertLiteral`).
 */
function literalHandedToLibrary(
  node: ts.Node,
  ctx: Ctx,
  seen: Set<ts.Node>,
  held: ts.Type | undefined,
  // The container itself, where it sits in the literal.
  container: ts.Node,
): boolean {
  let literal: ts.Node = node;

  while (
    ts.isPropertyAssignment(literal) ||
    ts.isShorthandPropertyAssignment(literal) ||
    ts.isObjectLiteralExpression(literal) ||
    ts.isArrayLiteralExpression(literal) ||
    valueWrapper(literal)
  ) {
    const parent = literal.parent;

    if (
      !(
        ts.isPropertyAssignment(parent) ||
        ts.isShorthandPropertyAssignment(parent) ||
        ts.isObjectLiteralExpression(parent) ||
        ts.isArrayLiteralExpression(parent) ||
        valueWrapper(parent)
      )
    )
      break;
    literal = parent;
  }
  const call = literal.parent;

  if (
    !call ||
    !(ts.isCallExpression(call) || ts.isNewExpression(call)) ||
    !(call.arguments ?? []).some((argument) => argument === literal)
  )
    return false;
  const callee = skipValueWrappers(call.expression);
  const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
  const qualified =
    ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
      ? `${callee.expression.text}.${callee.name.text}`
      : ts.isIdentifier(callee)
        ? callee.text
        : undefined;
  const index = [...(call.arguments ?? [])].findIndex((argument) => argument === literal);

  // Only functions of the standard library known to read what they are given and keep none of it: a collection, a
  // promise, a mutator or a package may keep it, and what is written through it later is not followed.
  if (
    qualified === undefined ||
    calleeKind(name, ctx) !== 'external' ||
    !(ts.isCallExpression(call)
      ? COPYING_CALLS.has(qualified)
      : COPYING_CONSTRUCTORS.get(qualified) === index)
  )
    return false;

  // A body a request or response is given as a stream is kept; any other body is copied.
  if (ts.isNewExpression(call) && (qualified === 'Request' || qualified === 'Response')) {
    const property =
      node.parent && ts.isObjectLiteralExpression(node.parent) && node.parent.parent === call
        ? node
        : undefined;
    const key =
      property && (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property))
        ? property.name.getText()
        : undefined;

    if (key !== 'body' && key !== 'headers' && key !== 'method') return false;

    if (key === 'body' && (held === undefined || mayBeStream(held))) return false;
  }

  return (
    inertLiteral(literal, container, ctx) &&
    (call.arguments ?? []).every(
      (argument) => argument === literal || !mayBeProjectValue(argument, ctx, seen),
    ) &&
    !(ts.isCallExpression(call) && callbackMayKeep(call, literal, ctx, seen))
  );
}

/**
 * Whether a literal holding a container holds nothing a call it is handed to may run with the container in reach
 * (`JSON.stringify({ holder, toJSON() { this.holder.svc = svc; } })`): only plain properties with a name written out
 * and elements, each the container, a nested literal of the same kind, or a value that may not be a function. A
 * method, an accessor, a computed name or a spread may be anything.
 */
function inertLiteral(literal: ts.Node, container: ts.Node, ctx: Ctx): boolean {
  const value = (expression: ts.Expression): boolean => {
    const inner = skipValueWrappers(expression);

    if (
      contains(inner, container) &&
      !ts.isObjectLiteralExpression(inner) &&
      !ts.isArrayLiteralExpression(inner)
    )
      return true;

    if (ts.isObjectLiteralExpression(inner) || ts.isArrayLiteralExpression(inner))
      return inertLiteral(inner, container, ctx);

    // Only a function in it is run with the literal as `this` (`toJSON`), the container in reach; another value,
    // project code or not, is run on itself and gets nothing of the literal.
    return (
      !isFunctionLike(inner) &&
      !ts.isClassExpression(inner) &&
      !mayBeCallable(ctx.checker.getTypeAtLocation(inner))
    );
  };
  const inner = skipValueWrappers(literal as ts.Expression);

  if (ts.isArrayLiteralExpression(inner))
    return inner.elements.every(
      (element) => ts.isOmittedExpression(element) || (!ts.isSpreadElement(element) && value(element)),
    );

  if (!ts.isObjectLiteralExpression(inner)) return false;

  return inner.properties.every((property) => {
    if (ts.isShorthandPropertyAssignment(property))
      return !property.objectAssignmentInitializer && value(property.name);

    return (
      ts.isPropertyAssignment(property) &&
      !ts.isComputedPropertyName(property.name) &&
      value(property.initializer)
    );
  });
}

/** Calls of the standard library that read the values they are given and keep none of them. */
const COPYING_CALLS = new Set([
  'JSON.stringify',
  'String',
  'Number',
  'Object.keys',
  'structuredClone',
  'Array.isArray',
]);
/** Constructors of the standard library that copy the init they are given, with the argument it is at. */
const COPYING_CONSTRUCTORS = new Map([
  ['Request', 1],
  ['Response', 1],
  ['Headers', 0],
  ['URL', 0],
  ['URLSearchParams', 0],
]);

/** Whether a value may be a stream (kept by a request or response it is the body of): any type not shown otherwise. */
function mayBeStream(type: ts.Type): boolean {
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return true;

  if (type.isUnion()) return type.types.some(mayBeStream);

  return /Stream/.test(type.getSymbol()?.getName() ?? '');
}

/** Methods of the standard library's arrays, strings, maps and sets that never change the value they are called on. */
const READ_ONLY_METHODS = new Map([
  [
    'Array',
    [
      'at',
      'concat',
      'entries',
      'every',
      'filter',
      'find',
      'findIndex',
      'findLast',
      'findLastIndex',
      'flat',
      'flatMap',
      'forEach',
      'includes',
      'indexOf',
      'join',
      'keys',
      'lastIndexOf',
      'map',
      'reduce',
      'reduceRight',
      'slice',
      'some',
      'toLocaleString',
      'toReversed',
      'toSorted',
      'toSpliced',
      'toString',
      'values',
      'with',
    ],
  ],
  ['String', ['at', 'charAt', 'endsWith', 'includes', 'indexOf', 'slice', 'split', 'startsWith', 'trim']],
  ['Map', ['entries', 'forEach', 'get', 'has', 'keys', 'values']],
  ['Set', ['entries', 'forEach', 'has', 'keys', 'values']],
]);

/**
 * Whether an argument of a collection method may be a callback given the collection itself (the third parameter of
 * `forEach`, `map` or `filter`): any function but one written in place with fewer parameters, no rest and no
 * `arguments`.
 */
function callbackMayGetReceiver(
  argument: ts.Expression,
  checker: ts.TypeChecker,
  // Whether the method takes a callback, so that a value of a type not known may be one.
  takesCallback: boolean,
): boolean {
  const value = skipValueWrappers(argument);

  if (isFunctionLike(value))
    return (
      value.parameters.length >= 3 ||
      value.parameters.some((each) => each.dotDotDotToken) ||
      readsArguments(value)
    );
  const type = checker.getTypeAtLocation(value);

  return (
    (takesCallback && (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0) ||
    type.getCallSignatures().length > 0
  );
}

/** The methods of `READ_ONLY_METHODS` that call a callback they are handed. */
const CALLBACK_METHODS = new Set([
  'every',
  'filter',
  'find',
  'findIndex',
  'findLast',
  'findLastIndex',
  'flatMap',
  'forEach',
  'map',
  'reduce',
  'reduceRight',
  'some',
]);

/**
 * Whether a member called is one of `READ_ONLY_METHODS`, declared by TypeScript's own library on that collection (or
 * its read-only form), not a method of the same name of another value.
 */
function readOnlyCollectionMethod(member: ts.PropertyAccessExpression, checker: ts.TypeChecker): boolean {
  const declarations = checker.getSymbolAtLocation(member.name)?.declarations ?? [];

  return (
    declarations.length > 0 &&
    declarations.every((declaration) => {
      const owner = declaration.parent;

      if (!defaultLibrary(declaration) || !ts.isInterfaceDeclaration(owner)) return false;
      const collection = owner.name.text.replace(/^Readonly/, '');

      return READ_ONLY_METHODS.get(collection)?.includes(member.name.text) === true;
    })
  );
}

/**
 * Whether a call a container is handed to may put project code in it: a call of project code, or of a local function
 * whose parameter does (see `storesProjectValue`).
 */
function calleeMayStore(
  call: ts.CallExpression,
  argument: ts.Expression,
  ctx: Ctx,
  seen: Set<ts.Node>,
): boolean {
  const { checker } = ctx;
  const value = skipValueWrappers(call.expression);
  const named = ts.isPropertyAccessExpression(value)
    ? value.name
    : ts.isIdentifier(value)
      ? value
      : undefined;

  if (named === undefined) return true;
  let symbol = checker.getSymbolAtLocation(named);

  try {
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  } catch {
    return true;
  }
  const declarations = symbol?.declarations ?? [];

  if (declarations.length === 0) return false;

  return declarations.some((declaration) => {
    const file = declaration.getSourceFile();
    const fileName = path.resolve(file.fileName);

    if (ctx.projectSet.has(fileName)) return true;

    if (file.isDeclarationFile || fileName.split(path.sep).includes('node_modules')) return false;
    const fn =
      ts.isVariableDeclaration(declaration) && declaration.initializer
        ? skipValueWrappers(declaration.initializer)
        : declaration;

    // One reading its `arguments` (`arguments[0].svc = svc`) may write to whatever it is handed.
    if (!isFunctionLike(fn) || readsArguments(fn)) return true;
    // A local function: what it does with the parameter it gets the container in, judged the same way. A rest or
    // destructured parameter, or none (`arguments`), may do anything.
    // Where it lands at run time, past spreads of known length (`fill(...[0, 0] as const, holder)`); after one of
    // unknown length, which parameter gets it is not known.
    let index: number | undefined = 0;

    for (const each of call.arguments) {
      if (each === argument) break;
      const length = ts.isSpreadElement(each) ? knownLength(each.expression, ctx.checker) : 1;

      if (length === undefined) {
        index = undefined;
        break;
      }
      index += length;
    }

    if (index === undefined) return true;
    const parameter = fn.parameters[index];

    if (parameter === undefined || parameter.dotDotDotToken || !ts.isIdentifier(parameter.name)) return true;

    if (seen.has(parameter)) return false;
    seen.add(parameter);

    return storesProjectValue(parameter.name, ctx, seen, ctx.checker.getTypeAtLocation(argument));
  });
}

/**
 * Whether a literal, function or class names project code: any name in it, in a value position and declared outside
 * it, that may stand for project code. Property names and types are not values.
 */
function namesProjectValue(node: ts.Node, ctx: Ctx, seen: Set<ts.Node>): boolean {
  const { checker } = ctx;

  return descendants(node).some((each) => {
    if (!ts.isIdentifier(each) || each.text === 'arguments' || inTypePosition(each)) return false;
    const parent = each.parent;

    if (
      (ts.isPropertyAccessExpression(parent) && parent.name === each) ||
      ((ts.isPropertyAssignment(parent) ||
        ts.isMethodDeclaration(parent) ||
        ts.isPropertyDeclaration(parent) ||
        ts.isGetAccessorDeclaration(parent) ||
        ts.isSetAccessorDeclaration(parent) ||
        ts.isPropertySignature(parent) ||
        ts.isJsxAttribute(parent)) &&
        parent.name === each) ||
      (ts.isLabeledStatement(parent) && parent.label === each) ||
      (ts.isBreakOrContinueStatement(parent) && parent.label === each) ||
      // `{ a: x }` in a binding pattern: the property name is not a value.
      (ts.isBindingElement(parent) && parent.propertyName === each) ||
      ts.isQualifiedName(parent)
    )
      return false;
    const symbol =
      ts.isShorthandPropertyAssignment(parent) && parent.name === each
        ? checker.getShorthandAssignmentValueSymbol(parent)
        : checker.getSymbolAtLocation(each);

    // Declared inside it: its own parameters, locals and members.
    if (
      symbol?.declarations?.length &&
      symbol.declarations.every((declaration) => contains(node, declaration))
    )
      return false;

    return identifierMayBeProject(each, ctx, seen);
  });
}

/**
 * Whether a call may hand a test context to a local function that can receive one and also receives something else,
 * or uses it in ways not followed (see `contextReach`, `contextEscapes`): its first argument is not plainly a value,
 * so the call may come from a test with a real context, where the function's assertions are not counted. Decided
 * from the file's structure alone, never from which test is being read, so it does not depend on the order tests are
 * analysed in.
 */
function handsContextToMixedCallback(node: Invocation, body: ts.Node, checker: ts.TypeChecker): boolean {
  const fn = body.parent;

  if (!ts.isCallExpression(node) || !fn || !isFunctionLike(fn)) return false;
  const reach = contextReach(fn.getSourceFile(), checker);

  // Only a function that can really receive a context: one passed by name to the runner, reached from one with a
  // test's context, or handed a value derived from a context that is not traced (`let c; c = t; check(c)`). An
  // ordinary helper (`check(x) { expect(x).toBe(2) }`) is judged as any other call.
  if (!reach.contextual.has(fn) || !(reach.real.has(fn) || reach.unknownContext.has(fn))) return false;

  // Reached also with something else or with an untraced context, or using its context in ways no context is traced
  // through (handing it to a call, storing it, `arguments`, a rest parameter).
  if (
    !reach.unknown.has(fn) &&
    !reach.fake.has(fn) &&
    !reach.unknownContext.has(fn) &&
    !contextEscapes(fn as ts.SignatureDeclaration, checker)
  )
    return false;

  // Opaque only when what the call hands it may be a context: a parameter, or an untraced value derived from one
  // (`let c; c = t`). A literal, an object written there or an ordinary value (`svc.price(1)`) is not.
  const traced = traceArgument(node.arguments[0], checker);

  if (traced === 'value') return false;

  if (traced !== 'unknown') return true;

  return derivedParameters(node.arguments[0] as ts.Expression, checker).some((parameter) => {
    const owner = parameter.parent;

    return (
      isFunctionLike(owner) &&
      owner.parameters[0] === parameter &&
      (reach.real.has(owner) || reach.unknownContext.has(owner) || isContextParameter(parameter, checker, 0))
    );
  });
}

const assignedValuesCache = new WeakMap<ts.SourceFile, Map<ts.Symbol, ts.Expression[]>>();

/**
 * What each variable of a file is assigned anywhere (`x = …`, `x += …`, and the whole value of a destructuring
 * assignment it is a target of), for following an untraced value back to the parameters it may come from.
 */
function assignedValuesOf(source: ts.SourceFile, checker: ts.TypeChecker): Map<ts.Symbol, ts.Expression[]> {
  const cached = assignedValuesCache.get(source);

  if (cached) return cached;
  const values = new Map<ts.Symbol, ts.Expression[]>();
  const add = (symbol: ts.Symbol | undefined, value: ts.Expression) => {
    if (symbol) values.set(symbol, [...(values.get(symbol) ?? []), value]);
  };

  for (const node of descendants(source)) {
    if (
      !ts.isBinaryExpression(node) ||
      node.operatorToken.kind < ts.SyntaxKind.FirstAssignment ||
      node.operatorToken.kind > ts.SyntaxKind.LastAssignment
    )
      continue;
    const target = skipValueWrappers(node.left);

    if (ts.isIdentifier(target)) add(checker.getSymbolAtLocation(target), node.right);
    else if (ts.isObjectLiteralExpression(target) || ts.isArrayLiteralExpression(target))
      for (const item of descendants(target))
        add(
          ts.isShorthandPropertyAssignment(item)
            ? checker.getShorthandAssignmentValueSymbol(item)
            : ts.isIdentifier(item)
              ? checker.getSymbolAtLocation(item)
              : undefined,
          node.right,
        );
  }
  assignedValuesCache.set(source, values);

  return values;
}

/**
 * The parameters an expression may derive from, through the variables it reads, their initializers and everything
 * they are assigned anywhere in the file (cycles end).
 */
function derivedParameters(
  expression: ts.Node,
  checker: ts.TypeChecker,
  seen = new Set<ts.Symbol>(),
): ts.ParameterDeclaration[] {
  const found: ts.ParameterDeclaration[] = [];
  const assigned = assignedValuesOf(expression.getSourceFile(), checker);

  for (const node of [expression, ...descendants(expression)]) {
    const symbol =
      node.parent && ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
        ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : ts.isIdentifier(node)
          ? checker.getSymbolAtLocation(node)
          : undefined;

    if (!symbol || seen.has(symbol)) continue;
    seen.add(symbol);
    const declaration = symbol.valueDeclaration;

    if (declaration && ts.isParameter(declaration)) found.push(declaration);
    let holder: ts.Node | undefined = declaration;

    while (holder && ts.isBindingElement(holder)) holder = holder.parent.parent;

    // A member destructured from a parameter (`({ assert }) => check(assert)`) derives from that parameter.
    if (holder && holder !== declaration && ts.isParameter(holder)) found.push(holder);

    if (holder && ts.isVariableDeclaration(holder) && holder.initializer)
      found.push(...derivedParameters(holder.initializer, checker, seen));

    for (const value of assigned.get(symbol) ?? []) found.push(...derivedParameters(value, checker, seen));
  }

  return found;
}

/**
 * Where a value handed to a function comes from, through `const` aliases (`const context = t`) and type assertions:
 * a parameter, a value plainly not a context (a literal, an object, array, function or class written there, a
 * `const` holding one), or `unknown` (a `let`, a destructured name, a member, a call's result, an import).
 */
function traceArgument(
  argument: ts.Expression | undefined,
  checker: ts.TypeChecker,
  depth = 0,
): ts.ParameterDeclaration | 'value' | 'unknown' {
  if (argument === undefined) return 'value';
  const value = skipValueWrappers(argument);

  if (depth > 20) return 'unknown';

  if (ts.isIdentifier(value)) {
    if (value.text === 'undefined') return 'value';
    const declaration = checker.getSymbolAtLocation(value)?.valueDeclaration;

    if (declaration && ts.isParameter(declaration)) return declaration;

    // A `const`, or a `let` or `var` never assigned again (`let context = t`), stands for its initializer.
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      ts.isIdentifier(declaration.name) &&
      declaration.initializer &&
      ((ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0 ||
        neverReassigned(declaration, checker))
    )
      return traceArgument(declaration.initializer, checker, depth + 1);

    return declaration && (ts.isFunctionDeclaration(declaration) || ts.isClassDeclaration(declaration))
      ? 'value'
      : 'unknown';
  }

  return ts.isStringLiteralLike(value) ||
    ts.isNumericLiteral(value) ||
    ts.isBigIntLiteral(value) ||
    ts.isTemplateExpression(value) ||
    ts.isObjectLiteralExpression(value) ||
    ts.isArrayLiteralExpression(value) ||
    ts.isFunctionExpression(value) ||
    ts.isArrowFunction(value) ||
    ts.isClassExpression(value) ||
    value.kind === ts.SyntaxKind.TrueKeyword ||
    value.kind === ts.SyntaxKind.FalseKeyword ||
    value.kind === ts.SyntaxKind.NullKeyword
    ? 'value'
    : 'unknown';
}

/** Operators whose result is a fresh primitive: comparisons, arithmetic, bitwise, `in`, `instanceof`. */
const PRIMITIVE_OPERATORS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
  ts.SyntaxKind.PlusToken,
  ts.SyntaxKind.MinusToken,
  ts.SyntaxKind.AsteriskToken,
  ts.SyntaxKind.AsteriskAsteriskToken,
  ts.SyntaxKind.SlashToken,
  ts.SyntaxKind.PercentToken,
  ts.SyntaxKind.AmpersandToken,
  ts.SyntaxKind.BarToken,
  ts.SyntaxKind.CaretToken,
  ts.SyntaxKind.LessThanLessThanToken,
  ts.SyntaxKind.GreaterThanGreaterThanToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken,
  ts.SyntaxKind.InstanceOfKeyword,
  ts.SyntaxKind.InKeyword,
]);
const LOGICAL_OPERATORS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
]);

/**
 * Whether an expression holding a value is used only in a way that can neither read a member of it nor hand it on:
 * as an operand of a comparison or arithmetic, `!`, `typeof` or `void`, in a template substitution, as a condition,
 * or as an operand of `&&`, `||` or `??` whose own value is used that way.
 */
function primitiveUse(node: ts.Node): boolean {
  const parent = node.parent;

  if (ts.isParenthesizedExpression(parent)) return primitiveUse(parent);

  if (ts.isBinaryExpression(parent)) {
    if (PRIMITIVE_OPERATORS.has(parent.operatorToken.kind)) return true;

    return LOGICAL_OPERATORS.has(parent.operatorToken.kind) && primitiveUse(parent);
  }

  if (ts.isPrefixUnaryExpression(parent) || ts.isTypeOfExpression(parent) || ts.isVoidExpression(parent))
    return true;

  // A substitution of a template is turned into a string, but one of a tagged template is handed to the tag as it is
  // (`` fill`${holder}` ``).
  if (ts.isTemplateSpan(parent)) return !ts.isTaggedTemplateExpression(parent.parent.parent);

  if (ts.isExpressionStatement(parent)) return true;

  if (
    (ts.isIfStatement(parent) || ts.isWhileStatement(parent) || ts.isDoStatement(parent)) &&
    parent.expression === node
  )
    return true;

  return ts.isConditionalExpression(parent) && parent.condition === node;
}

/**
 * Whether a function's first parameter is shown to be unrelated to a test context: never used (and `arguments` never
 * read), or used only where a member of it cannot be read nor the value handed on (`primitiveUse`, as in
 * `(a, b) => a === b`). A destructured parameter, a member read, passing it to a call, storing, returning, spreading or
 * assigning it, and any use of `arguments` all may use it as a context.
 */
function unrelatedFirstParameter(fn: ts.SignatureDeclaration, checker: ts.TypeChecker): boolean {
  const parameter = fn.parameters[0];
  const body = (fn as ts.FunctionLikeDeclaration).body;

  if (readsArguments(fn)) return false;

  if (!parameter) return true;

  if (!ts.isIdentifier(parameter.name) || !body) return false;
  const symbol = checker.getSymbolAtLocation(parameter.name);

  return descendants(body).every((node) => {
    if (!ts.isIdentifier(node)) return true;

    // `{ t }` stores it: the name of a shorthand property refers to the property, its value to the parameter.
    if (ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node)
      return checker.getShorthandAssignmentValueSymbol(node.parent) !== symbol;

    return checker.getSymbolAtLocation(node) !== symbol || primitiveUse(node);
  });
}

/**
 * Whether a node reads a function's `arguments`: the name used as a value, not a property name, a key
 * (`{ arguments: [] }`, `const { arguments: args } = …`), a member name or a type.
 */
function argumentsReference(node: ts.Node): boolean {
  if (!ts.isIdentifier(node) || node.text !== 'arguments' || inTypePosition(node)) return false;
  const parent = node.parent;

  return !(
    ((ts.isPropertyAccessExpression(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent)) &&
      parent.name === node) ||
    (ts.isBindingElement(parent) && parent.propertyName === node) ||
    ts.isQualifiedName(parent) ||
    ((ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) && parent.label === node)
  );
}

/** Whether a function's body reads `arguments` (also in an arrow function inside it, which shares it). */
function readsArguments(fn: ts.Node): boolean {
  // An arrow has no `arguments` of its own: one in it is an outer function's, not what the arrow is called with.
  if (ts.isArrowFunction(fn)) return false;
  const body = (fn as ts.FunctionLikeDeclaration).body;
  let found = false;
  // Arrows share the function's `arguments`; a nested function, method, accessor or constructor has its own.
  const visit = (node: ts.Node): void => {
    if (found) return;

    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node) ||
      ts.isConstructorDeclaration(node) ||
      ts.isClassStaticBlockDeclaration(node)
    )
      return;

    if (argumentsReference(node)) {
      found = true;

      return;
    }
    ts.forEachChild(node, visit);
  };

  // Parameter defaults run with the function's `arguments` too (`function check(o = arguments[1])`, also in a pattern).
  for (const parameter of (fn as ts.FunctionLikeDeclaration).parameters ?? []) visit(parameter);

  if (body !== undefined) visit(body);

  return found;
}

interface ContextReach {
  /** Local functions whose first parameter can receive a real test context. */
  real: Set<ts.Node>;
  /** Local functions whose first parameter can receive something plainly not a context. */
  fake: Set<ts.Node>;
  /** Local functions whose first parameter can receive a value not traced (a `let`, a member, a call's result). */
  unknown: Set<ts.Node>;
  /**
   * Of those, the functions whose untraced value may be a real context: it is derived from the context parameter of a
   * test or hook callback (`let c; c = t; check(c)`, `check(t.x)`, `check(wrap(t))`), or from the first parameter of a
   * function that can receive one.
   */
  unknownContext: Set<ts.Node>;
  /**
   * Local functions that use their first parameter as a context may be used: they read a member of it
   * (`t.assert.equal`, `t.mock.fn`, `t.test`), or hand it to one that does. Only for these does what they receive
   * decide anything.
   */
  contextual: Set<ts.Node>;
}

const contextReachCache = new WeakMap<ts.SourceFile, { runner: RunnerApi; reach: ContextReach }>();
/** Files whose `contextReach` is being computed: reads of it meanwhile see nothing. */
const computingReach = new Set<ts.SourceFile>();

/**
 * What the first parameter of each local function of a file can receive, computed once per file as a fixpoint over
 * how functions forward their first parameter (`outer(t) { helper(t) }`, also to themselves). A function receives a
 * real context when it is passed by name as a test, suite or hook callback, or called with the context of an inline
 * test, hook or subtest callback; something else when called with any other value, or used in a way static analysis
 * does not follow (`rows.map(check)`, `check.call(…)`). Deterministic and independent of the order tests are read in.
 */
function contextReach(source: ts.SourceFile, checker: ts.TypeChecker): ContextReach {
  const cached = contextReachCache.get(source);

  if (cached && cached.runner === runner) return cached.reach;

  // A runner that hands its callbacks no context (Jest's `done`) has none to follow.
  if (!runner.testContext)
    return {
      real: new Set(),
      fake: new Set(),
      unknown: new Set(),
      unknownContext: new Set(),
      contextual: new Set(),
    };

  if (computingReach.has(source)) {
    provisionalAnswers++;

    return {
      real: new Set(),
      fake: new Set(),
      unknown: new Set(),
      unknownContext: new Set(),
      contextual: new Set(),
    };
  }
  computingReach.add(source);

  try {
    const functions = new Map<ts.Symbol, ts.SignatureDeclaration>();

    for (const node of descendants(source)) {
      const name = ts.isFunctionDeclaration(node)
        ? node.name
        : (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
            ts.isVariableDeclaration(node.parent) &&
            ts.isIdentifier(node.parent.name)
          ? node.parent.name
          : undefined;
      const symbol = name && checker.getSymbolAtLocation(name);

      // A function with no parameter may still read what it is handed through `arguments`.
      if (symbol && ((node as ts.SignatureDeclaration).parameters.length > 0 || readsArguments(node)))
        functions.set(symbol, node as ts.SignatureDeclaration);
    }
    const named = new Set<ts.Node>(functions.values());
    const callbacks = referencedCallbacks(source, checker);
    const real = new Set<ts.Node>(callbacks);
    const fake = new Set<ts.Node>();
    const unknown = new Set<ts.Node>();
    const unknownContext = new Set<ts.Node>();
    /** `from` hands its first parameter to `to`. */
    const forwards: [ts.Node, ts.Node][] = [];
    /** `from` hands `to` an untraced value derived from its first parameter (`wrap(t) { check(t.x) }`). */
    const derivedForwards: [ts.Node, ts.Node][] = [];
    const derivedFrom = (expression: ts.Node) => derivedParameters(expression, checker);
    /** Whether a parameter is the context of an inline test, hook or subtest callback (not one passed by name). */
    const inlineContext = (parameter: ts.ParameterDeclaration): boolean => {
      const owner = parameter.parent;

      return isFunction(owner) && !named.has(owner) && isContextParameter(parameter, checker, 0);
    };
    /** Where a value handed first to a function comes from: a local function's first parameter, a real context, or neither. */
    const origin = (
      argument: ts.Expression | undefined,
      depth = 0,
    ): ts.Node | 'real' | 'fake' | 'unknown' => {
      const traced = traceArgument(argument, checker);

      if (traced === 'value') return 'fake';

      if (traced === 'unknown' || depth > 20) return 'unknown';
      const owner = traced.parent;

      if (!isFunctionLike(owner)) return 'unknown';

      // The context of an inline registration callback, at the position it takes it (`(row, ctx) => …` with `test.for`).
      if (isFunction(owner) && !named.has(owner) && isContextParameter(traced, checker, 0)) return 'real';

      // A parameter other than a function's first, or of a function static analysis does not follow (a `forEach`
      // callback's row, a table row): not known.
      if (owner.parameters[0] !== traced) return 'unknown';

      if (callbacks.has(owner) || named.has(owner)) return owner;

      if (!isFunction(owner)) return 'unknown';
      const call = owner.parent;

      if (!ts.isCallExpression(call) || !call.arguments.includes(owner)) return 'unknown';
      const callee = skipParens(call.expression);

      // `t.test('child', (child) => …)` on a context: the child's context comes from wherever `t` does.
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'test') {
        const receiver = traceArgument(callee.expression, checker);

        return receiver === 'value' || receiver === 'unknown'
          ? 'unknown'
          : origin(callee.expression, depth + 1);
      }

      return 'unknown';
    };

    for (const node of descendants(source)) {
      if (!ts.isIdentifier(node)) continue;
      const symbol = checker.getSymbolAtLocation(node);
      const fn = symbol && functions.get(symbol);

      if (!fn) continue;
      const declared = ts.isFunctionDeclaration(fn) ? fn.name : (fn.parent as ts.VariableDeclaration).name;

      if (node === declared) continue;
      let use: ts.Node = node;

      while (ts.isParenthesizedExpression(use.parent)) use = use.parent;
      const parent = use.parent;

      if (ts.isCallExpression(parent) && parent.expression === use) {
        const from = origin(parent.arguments[0]);

        if (from === 'real') real.add(fn);
        else if (from === 'fake') fake.add(fn);
        else if (from === 'unknown') {
          unknown.add(fn);

          // Untraced, but derived from a context (`let c; c = t; check(c)`): it may be a real one. An ordinary value
          // (`check(svc.price(1))`, an import, a `let` that never touches a context) is not.
          for (const parameter of derivedFrom(parent.arguments[0] ?? parent)) {
            const owner = parameter.parent;

            if (inlineContext(parameter)) unknownContext.add(fn);
            else if (
              isFunctionLike(owner) &&
              owner.parameters[0] === parameter &&
              (named.has(owner) || callbacks.has(owner))
            )
              derivedForwards.push([owner, fn]);
          }
        } else forwards.push([from, fn]);
      } else if (
        ts.isCallExpression(parent) &&
        parent.arguments.some((argument) => skipParens(argument) === node)
      ) {
        // Passed by name as a callback was seeded above; passed to anything else, it may receive anything.
        const registration = testRegistration(parent) ?? describeRegistration(parent);
        const callback = registration
          ? registration.callback
          : runner.hooks.has(runnerExport(skipParens(parent.expression))?.name ?? '')
            ? parent.arguments.at(-1)
            : undefined;

        if (!callbacks.has(fn) || callback === undefined || skipParens(callback) !== node) fake.add(fn);
      } else fake.add(fn);
    }

    // Each round adds to a set or ends: the sets only grow, so the loop ends; the cap guards it all the same.
    let capped = false;

    for (let changed = true, rounds = 0; changed; rounds++) {
      if (rounds > iterationLimit) {
        capped = true;
        break;
      }
      changed = false;

      for (const [from, to] of forwards) {
        if (real.has(from) && !real.has(to)) {
          real.add(to);
          changed = true;
        }

        if (fake.has(from) && !fake.has(to)) {
          fake.add(to);
          changed = true;
        }

        if (unknown.has(from) && !unknown.has(to)) {
          unknown.add(to);
          changed = true;
        }

        if (unknownContext.has(from) && !unknownContext.has(to)) {
          unknownContext.add(to);
          changed = true;
        }
      }

      // An untraced value derived from the first parameter of a function that can receive a context may be one.
      for (const [from, to] of derivedForwards)
        if ((real.has(from) || unknownContext.has(from)) && !unknownContext.has(to)) {
          unknownContext.add(to);
          changed = true;
        }
    }
    // Functions reading a member of their first parameter, and those handing it to one (a fixpoint the other way).
    const contextual = new Set<ts.Node>();

    for (const fn of new Set<ts.Node>([...named, ...callbacks]))
      if (!unrelatedFirstParameter(fn as ts.SignatureDeclaration, checker)) contextual.add(fn);

    for (let changed = true, rounds = 0; changed; rounds++) {
      if (rounds > iterationLimit) {
        capped = true;
        break;
      }
      changed = false;

      for (const [from, to] of forwards)
        if (contextual.has(to) && !contextual.has(from)) {
          contextual.add(from);
          changed = true;
        }
    }

    // Stopped at the cap: nothing is known of any function, so every one may receive an untraced context and none is
    // read as a context.
    if (capped) {
      iterationCapHit('context reach');

      for (const fn of new Set<ts.Node>([...named, ...callbacks])) {
        unknown.add(fn);
        unknownContext.add(fn);
        contextual.add(fn);
      }
    }
    const reach = { real, fake, unknown, unknownContext, contextual };
    contextReachCache.set(source, { runner, reach });

    return reach;
  } finally {
    computingReach.delete(source);
  }
}

/**
 * The position of the context among the parameters of a registration's callback: the first, the second for a table
 * run with `for` (Vitest's `test.for(rows)(name, (row, ctx) => …)`), or none for one run with `each`, whose callback
 * takes a row's values.
 */
function registrationContextIndex(call: ts.CallExpression): number | undefined {
  const registration = testRegistration(call) ?? describeRegistration(call);

  if (!registration?.modifiers.includes('each')) return 0;
  const factory = registrationFactory(call);

  return factory !== undefined && propertyChain(factory).includes('for') ? 1 : undefined;
}

const callbackIndexCache = new WeakMap<
  ts.SourceFile,
  { runner: RunnerApi; indexes: Map<ts.Node, Set<number | undefined>> }
>();

/**
 * Where a function takes the test context: for one a registration takes as its callback, inline or by name, the
 * position `registrationContextIndex` gives; for any other function its first parameter.
 */
function registeredContextIndexes(fn: ts.Node, checker: ts.TypeChecker): Set<number | undefined> | undefined {
  const source = fn.getSourceFile();
  let cached = callbackIndexCache.get(source);

  if (!cached || cached.runner !== runner) {
    const indexes = new Map<ts.Node, Set<number | undefined>>();

    for (const node of descendants(source)) {
      if (!ts.isCallExpression(node)) continue;
      const registration = testRegistration(node) ?? describeRegistration(node);

      if (!registration?.callback) continue;
      const callback = testFunction(registration.callback, checker);

      if (callback)
        indexes.set(callback, (indexes.get(callback) ?? new Set()).add(registrationContextIndex(node)));
    }
    cached = { runner, indexes };
    callbackIndexCache.set(source, cached);
  }

  return cached.indexes.get(fn);
}

/**
 * Whether a function is registered in ways that hand it the context at different positions, or a context in one and a
 * table row in another (`test.each(rows)('row', check)` and `test('normal', check)`): which one its parameter is depends on
 * the registration, so outside one it is no context, and in the one that hands a context it is not known either.
 */
function contextIndexConflict(fn: ts.Node, checker: ts.TypeChecker): boolean {
  return (registeredContextIndexes(fn, checker)?.size ?? 0) > 1;
}

function contextIndexOf(fn: ts.Node, checker: ts.TypeChecker): number | undefined {
  const indexes = registeredContextIndexes(fn, checker);

  if (indexes === undefined) return 0;

  return indexes.size === 1 ? [...indexes][0] : undefined;
}

const referencedCallbackCache = new WeakMap<ts.SourceFile, { runner: RunnerApi; callbacks: Set<ts.Node> }>();

/**
 * The local functions a file passes by name as the callback of a test, suite or hook registration (`test('x',
 * check)`, `before(setup)`): their first parameter is the context the runner hands them.
 */
function referencedCallbacks(source: ts.SourceFile, checker: ts.TypeChecker): Set<ts.Node> {
  const cached = referencedCallbackCache.get(source);

  if (cached && cached.runner === runner) return cached.callbacks;
  const callbacks = new Set<ts.Node>();

  for (const node of descendants(source)) {
    if (!ts.isCallExpression(node)) continue;
    const registration = testRegistration(node) ?? describeRegistration(node);

    // A table-driven registration (`test.each(rows)`, `describe.each(rows)`, Vitest's `test.for(rows)`) hands its
    // callback a row first, not a context.
    if (registration?.modifiers.includes('each')) continue;
    const callback = registration
      ? registration.callback
      : runner.hooks.has(runnerExport(skipParens(node.expression))?.name ?? '')
        ? node.arguments.at(-1)
        : undefined;
    const value = callback && skipParens(callback);

    if (value === undefined || isFunction(value)) continue;
    const fn = testFunction(value, checker);

    if (fn) callbacks.add(fn);
  }
  referencedCallbackCache.set(source, { runner, callbacks });

  return callbacks;
}

/**
 * Whether the argument after a spied member's name supplies its implementation. With Vitest and Jest that argument
 * is an access type (`spyOn(object, 'name', 'get')`), so only a function written there counts. With Node's test
 * runner (whose mocks are configured through `.mock`) it is the implementation: anything that may be a function
 * counts, also by reference (`mock.method(object, 'name', replacement)`), and only a value that is plainly not one
 * (a string, number, object or array literal, or a constant holding one) does not.
 */
function suppliesImplementation(argument: ts.Expression, checker: ts.TypeChecker, depth = 0): boolean {
  const value = skipParens(argument);

  if (isFunction(value)) return true;

  if (runner.mockController === undefined || depth > 10) return false;

  if (
    ts.isStringLiteralLike(value) ||
    ts.isTemplateExpression(value) ||
    ts.isNumericLiteral(value) ||
    ts.isBigIntLiteral(value) ||
    ts.isObjectLiteralExpression(value) ||
    ts.isArrayLiteralExpression(value) ||
    ts.isRegularExpressionLiteral(value) ||
    value.kind === ts.SyntaxKind.NullKeyword ||
    value.kind === ts.SyntaxKind.TrueKeyword ||
    value.kind === ts.SyntaxKind.FalseKeyword ||
    (ts.isIdentifier(value) && value.text === 'undefined') ||
    ts.isVoidExpression(value)
  )
    return false;

  if (ts.isIdentifier(value)) {
    const declaration = checker.getSymbolAtLocation(value)?.valueDeclaration;

    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0 &&
      declaration.initializer
    )
      return suppliesImplementation(declaration.initializer, checker, depth + 1);
  }

  return true;
}

function collectMocks(source: ts.SourceFile, ctx: Ctx): MockRecord[] {
  const { checker, projectSet, root } = ctx;
  const records: MockRecord[] = [];
  const spyTargets = (spy: ts.Expression): string[] => {
    const target = skipParens(spy);

    if (!ts.isCallExpression(target)) return [];
    const role = mockCall(target, checker);

    if (role === 'wrap') {
      const argument = target.arguments[0];
      const id =
        argument && projectSymbolId(checker.getSymbolAtLocation(argument), checker, projectSet, root);

      return id ? [id] : [];
    }

    if (role !== 'spy') return [];
    const [object, nameNode] = target.arguments;
    const name = literalString(nameNode);

    if (!object || name === undefined) return [];
    let owner = checker.getSymbolAtLocation(object);

    if (owner && owner.flags & ts.SymbolFlags.Alias) owner = checker.getAliasedSymbol(owner);
    const member =
      owner && owner.flags & ts.SymbolFlags.ValueModule
        ? checker.getExportsOfModule(owner).find((item) => item.getName() === name)
        : checker.getTypeAtLocation(object).getProperty(name);
    const id = projectSymbolId(member, checker, projectSet, root);

    return id ? [id] : [];
  };
  const replacedTarget = (call: ts.CallExpression): string[] => {
    const argument = call.arguments[0];
    const id = argument && projectSymbolId(checker.getSymbolAtLocation(argument), checker, projectSet, root);

    return id ? [id] : [];
  };
  /** What configuring a mock made by `made` mocks: its targets, and for Node's `mock.fn(original)` the wrapper call. */
  const configured = (made: ts.Expression): Omit<MockRecord, 'node' | 'fileWide'> | undefined => {
    const call = skipParens(made);
    const role = mockCall(call, checker);

    if (role === 'create' && runner.mockController !== undefined && ts.isCallExpression(call))
      return { targets: replacedTarget(call), through: call };

    return role === 'spy' || role === 'wrap' || role === 'create' ? { targets: spyTargets(call) } : undefined;
  };
  const spyVariable = (identifier: ts.Identifier): Omit<MockRecord, 'node' | 'fileWide'> | undefined => {
    const declaration = checker.getSymbolAtLocation(identifier)?.valueDeclaration;

    if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer) return undefined;

    return configured(declaration.initializer);
  };

  for (const node of descendants(source)) {
    if (!ts.isCallExpression(node)) continue;
    const role = mockCall(node, checker);

    if (role && RECORDED_MOCK_ROLES.has(role)) {
      const implementation = node.arguments[2] && skipParens(node.arguments[2]);
      const targets =
        role === 'module_hoisted' || role === 'module'
          ? moduleExports(node.arguments[0], ctx)
          : // A spy given its implementation when made (Node's `mock.method(object, 'name', () => 1)`) is configured.
            role === 'spy' && implementation !== undefined && suppliesImplementation(implementation, checker)
            ? spyTargets(node)
            : // Node's `mock.fn(original, implementation)` stands for the original, configured, where it is called.
              replacedByMock(node, checker)
              ? replacedTarget(node)
              : [];
      records.push({
        node,
        fileWide: role === 'module_hoisted',
        targets,
        ...(replacedByMock(node, checker) ? { through: node } : {}),
      });
      continue;
    }
    // `<spy>.mockReturnValue(...)` and friends, only on real spies of the test runner.
    const callee = node.expression;

    if (
      (!ts.isPropertyAccessExpression(callee) && !ts.isElementAccessExpression(callee)) ||
      !runner.configureMethod.test(memberName(callee) ?? '')
    )
      continue;
    let receiver = skipParens(callee.expression);

    // Node's mocks hold their configuration methods in `.mock` (`spy.mock.mockImplementation(...)`); only for a
    // runner whose mocks do, as `x.mock` means something else elsewhere. The mock under it is checked like any other.
    if (runner.mockController !== undefined) {
      if (
        (!ts.isPropertyAccessExpression(receiver) && !ts.isElementAccessExpression(receiver)) ||
        memberName(receiver) !== runner.mockController
      )
        continue;
      receiver = skipParens(receiver.expression);
    }
    const receiverRole = mockCall(receiver, checker);

    const made =
      receiverRole === 'spy' || receiverRole === 'wrap' || receiverRole === 'create'
        ? configured(receiver)
        : ts.isIdentifier(receiver)
          ? spyVariable(receiver)
          : undefined;

    if (made) records.push({ node, fileWide: false, ...made });
  }

  return records;
}

/** Resolved module files by containing directory and specifier, for the run of one inventory. */
const resolvedModules = new Map<string, string | undefined>();

/** The file a module specifier resolves to from `containingFile`, or undefined when it does not resolve. */
function resolvedModuleFile(specifier: string, containingFile: string, ctx: Ctx): string | undefined {
  const key = `${path.dirname(containingFile)}\0${specifier}`;

  if (resolvedModules.has(key)) return resolvedModules.get(key);
  const resolved = ts.resolveModuleName(
    specifier,
    containingFile,
    ctx.compilerOptions,
    ts.sys,
  ).resolvedModule;
  const file = resolved ? path.resolve(resolved.resolvedFileName) : undefined;
  resolvedModules.set(key, file);

  return file;
}

/**
 * The file of the module `identifier` is imported from (a named, default or namespace import of the test file),
 * when the test file replaces that module with a hoisted module mock (`vi.mock('./api')`); otherwise undefined.
 */
function mockedModuleOf(identifier: ts.Identifier, ctx: Ctx): string | undefined {
  const declaration = ctx.checker.getSymbolAtLocation(identifier)?.declarations?.[0];
  let node: ts.Node | undefined = declaration;

  while (node && !ts.isImportDeclaration(node)) node = node.parent;

  if (!node || !ts.isImportDeclaration(node) || node.importClause?.isTypeOnly) return undefined;
  const specifier = literalString(node.moduleSpecifier);
  const source = node.getSourceFile();
  const file = specifier === undefined ? undefined : resolvedModuleFile(specifier, source.fileName, ctx);

  if (file === undefined) return undefined;
  let mocked = mockedModulesCache.get(source);

  if (!mocked) {
    mocked = new Set();

    for (const call of descendants(source)) {
      if (!ts.isCallExpression(call) || mockCall(call, ctx.checker) !== 'module_hoisted') continue;
      const argument = call.arguments[0] && skipParens(call.arguments[0]);
      const target =
        argument && ts.isCallExpression(argument) && argument.expression.kind === ts.SyntaxKind.ImportKeyword
          ? argument.arguments[0]
          : argument;
      const name = literalString(target);
      const resolved = name === undefined ? undefined : resolvedModuleFile(name, source.fileName, ctx);

      if (resolved !== undefined) mocked.add(resolved);
    }
    mockedModulesCache.set(source, mocked);
  }

  return mocked.has(file) ? file : undefined;
}

/** Per test file, the module files its hoisted module mocks replace. */
const mockedModulesCache = new WeakMap<ts.SourceFile, Set<string>>();

/** Globals a test can put a mock into: `window.x = mock`, `globalThis.x = mock`. */
const GLOBAL_HOLDERS = new Set(['window', 'globalThis', 'global', 'self']);
/** Configuration of a mock's result: the value it returns or resolves to, or an implementation returning it. */
const MOCK_RESULT = /^mock(?:Resolved|Rejected)?(?:Return)?Value(?:Once)?$|^mockImplementation(?:Once)?$/;

/** Whether an identifier names a global of the environment (declared only in declaration files, not imported). */
function isGlobalIdentifier(identifier: ts.Identifier, checker: ts.TypeChecker): boolean {
  const declarations = checker.getSymbolAtLocation(identifier)?.declarations ?? [];

  return declarations.length > 0 && declarations.every((item) => item.getSourceFile().isDeclarationFile);
}

function unwrapExpression(expression: ts.Expression): ts.Expression {
  let current = skipParens(expression);

  while (
    ts.isAsExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isTypeAssertionExpression(current)
  )
    current = skipParens(current.expression);

  return current;
}

/** The global member a write targets (`window.monaco = …` gives `monaco`), or undefined. */
function globalMemberWritten(left: ts.Expression, checker: ts.TypeChecker): string | undefined {
  const target = unwrapExpression(left);

  if (!ts.isPropertyAccessExpression(target)) return undefined;
  const holder = unwrapExpression(target.expression);

  return ts.isIdentifier(holder) && GLOBAL_HOLDERS.has(holder.text) && isGlobalIdentifier(holder, checker)
    ? target.name.text
    : undefined;
}

/** A value a test file hands to a mocked module or a global, and where project code would meet it. */
/**
 * A value a test file hands to a mocked module or a global, and where project code would meet it. `node` is the code
 * that hands it over, which must run before the project call; a hoisted module mock factory (`hoisted`) applies to
 * the whole file wherever it is written.
 */
type MockHolder = { value: ts.Node; node: ts.Node; hoisted?: boolean; module?: string; global?: string };

/**
 * Per function, the globals it assigns one of its parameters to, or a value built from it, by parameter index
 * (`(m) => { window.monaco = { ...m } }`).
 */
const globalSettersCache = new WeakMap<ts.Node, Map<number, string>>();

function globalSetter(
  fn: ts.SignatureDeclaration & { body?: ts.Node },
  checker: ts.TypeChecker,
): Map<number, string> {
  const cached = globalSettersCache.get(fn);

  if (cached) return cached;
  const found = new Map<number, string>();
  const parameters = fn.parameters.map((parameter) =>
    ts.isIdentifier(parameter.name) ? checker.getSymbolAtLocation(parameter.name) : undefined,
  );

  for (const node of fn.body ? descendants(fn.body) : []) {
    if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) continue;
    const name = globalMemberWritten(node.left, checker);

    if (name === undefined) continue;

    // The parameter itself or a value built from it (`window.monaco = { KeyMod, ...extra }`).
    for (const item of [node.right, ...descendants(node.right)]) {
      const index = ts.isIdentifier(item) ? parameters.indexOf(checker.getSymbolAtLocation(item)) : -1;

      if (index >= 0) found.set(index, name);
    }
  }
  globalSettersCache.set(fn, found);

  return found;
}

/**
 * Where a test file hands values to code it does not call itself: module mock factories (`vi.mock('./api', () =>
 * …)`), the result configured for a mock of a mocked module (`vi.mocked(load).mockResolvedValue(store)`), and
 * globals (`window.monaco = mock`, `vi.stubGlobal('monaco', mock)`, a helper that assigns its argument to a global).
 */
const fileMockHoldersCache = new WeakMap<ts.SourceFile, MockHolder[]>();

function fileMockHolders(source: ts.SourceFile, ctx: Ctx): MockHolder[] {
  const cached = fileMockHoldersCache.get(source);

  if (cached) return cached;
  const { checker } = ctx;
  const holders: MockHolder[] = [];
  const specifierFile = (argument: ts.Expression | undefined): string | undefined => {
    const node = argument && skipParens(argument);
    const target =
      node && ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
        ? node.arguments[0]
        : node;
    const name = literalString(target);

    return name === undefined ? undefined : resolvedModuleFile(name, source.fileName, ctx);
  };

  for (const node of descendants(source)) {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const name = globalMemberWritten(node.left, checker);

      if (name !== undefined) holders.push({ value: node.right, node, global: name });
      continue;
    }

    if (!ts.isCallExpression(node)) continue;
    const role = mockCall(node, checker);

    if (role === 'module_hoisted') {
      const file = specifierFile(node.arguments[0]);

      if (file !== undefined && node.arguments[1])
        holders.push({ value: node.arguments[1], node, hoisted: true, module: file });
      continue;
    }

    if (role === 'stub_global') {
      const name = literalString(node.arguments[0]);

      if (name !== undefined && node.arguments[1])
        holders.push({ value: node.arguments[1], node, global: name });
      continue;
    }
    const callee = skipParens(node.expression);

    // `<mock>.mockResolvedValue(value)` on an export of a mocked module, directly or through `vi.mocked(...)`.
    if (ts.isPropertyAccessExpression(callee) && MOCK_RESULT.test(callee.name.text) && node.arguments[0]) {
      let receiver = unwrapExpression(callee.expression);

      if (ts.isCallExpression(receiver) && mockCall(receiver, checker) !== undefined && receiver.arguments[0])
        receiver = unwrapExpression(receiver.arguments[0]);

      while (ts.isPropertyAccessExpression(receiver)) receiver = unwrapExpression(receiver.expression);
      const file = ts.isIdentifier(receiver) ? mockedModuleOf(receiver, ctx) : undefined;

      if (file !== undefined) holders.push({ value: node.arguments[0], node, module: file });
      continue;
    }

    // A helper that assigns an argument to a global (`setWindowMonaco(mock)`), wherever it is declared.
    let symbol = ts.isIdentifier(callee) ? checker.getSymbolAtLocation(callee) : undefined;

    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const declaration = symbol?.valueDeclaration;
    const fn =
      declaration && ts.isFunctionDeclaration(declaration)
        ? declaration
        : declaration && ts.isVariableDeclaration(declaration) && declaration.initializer
          ? skipParens(declaration.initializer)
          : undefined;

    if (
      fn &&
      (ts.isFunctionDeclaration(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) &&
      !fn.getSourceFile().isDeclarationFile
    )
      for (const [index, name] of globalSetter(fn, checker)) {
        const argument = node.arguments[index];

        if (argument) holders.push({ value: argument, node, global: name });
      }
  }
  fileMockHoldersCache.set(source, holders);

  return holders;
}

/** The member path below an identifier where it is used (`h.removeTabs.mock` gives `['removeTabs', 'mock']`). */
function usedPath(identifier: ts.Identifier): string[] {
  const path: string[] = [];
  let current: ts.Node = identifier;

  while (ts.isPropertyAccessExpression(current.parent) && current.parent.expression === current) {
    path.push(current.parent.name.text);
    current = current.parent;
  }

  return path;
}

/**
 * Whether a value holds the mock `root`: names it (on a compatible member path, so `{ save: h.save }` holds
 * `h.save` but not `h.load`), or names a local of the same file whose value does.
 */
function holdsMockRoot(value: ts.Node, root: MockReference, checker: ts.TypeChecker, depth = 0): boolean {
  for (const item of [value, ...descendants(value)]) {
    if (!ts.isIdentifier(item)) continue;
    const symbol = valueSymbol(item, checker);

    if (!symbol) continue;

    if (symbol === root.symbol) {
      const used = usedPath(item);
      const shorter = Math.min(used.length, root.path.length);

      if (used.slice(0, shorter).join('.') === root.path.slice(0, shorter).join('.')) return true;
      continue;
    }
    const initializer = variableInitializer(symbol.valueDeclaration);

    if (
      depth < 4 &&
      initializer &&
      initializer.getSourceFile() === value.getSourceFile() &&
      !contains(initializer, value) &&
      holdsMockRoot(initializer, root, checker, depth + 1)
    )
      return true;
  }

  return false;
}

/** A way project code could reach a mock or the page without being handed it, with a label for reports. */
type Route = {
  label: string;
  /**
   * The code that hands the mock over (an assignment to a global, a spy's creation, a configured result), any of
   * which must run before the project call; absent when the route does not depend on order (an import from a module
   * a hoisted mock replaces).
   */
  handOffs?: ts.Node[];
} & (
  | { kind: 'module'; file: string }
  | { kind: 'global'; name: string }
  | { kind: 'member'; symbol: ts.Symbol }
);

/**
 * Where in a test's run code outside or inside its body runs, relative to the body's own positions: in the body,
 * where it runs (a local function where it is called, never if it is not); before the body when it is module or
 * describe-level code of a describe enclosing the test, or a `beforeEach`/`beforeAll` hook there; in a helper of the
 * file, where the earliest call or hook registration of that helper runs, followed through helpers calling helpers;
 * never otherwise (another test, an `after` hook, a helper nothing shown calls).
 */
function handOffAt(
  node: ts.Node,
  body: ts.Node,
  checker: ts.TypeChecker,
  seen: Set<ts.Node> = new Set(),
): number {
  if (contains(body, node)) return invokedAt(node, body, checker);
  const registration = body.parent?.parent;

  for (let current = node.parent; current; current = current.parent) {
    if (!isFunctionLike(current)) continue;
    let fn: ts.Node = current;

    while (ts.isParenthesizedExpression(fn.parent)) fn = fn.parent;
    const call = fn.parent;

    if (!ts.isCallExpression(call) || !call.arguments.includes(fn as ts.Expression))
      return helperRunsAt(current, fn, body, checker, seen);
    const suite = describeRegistration(call);

    if (suite?.callback === fn) {
      // Code in a describe runs when tests are collected, for the tests inside it only.
      if (!registration || !contains(fn, registration)) return Number.POSITIVE_INFINITY;
      continue;
    }

    if (testRegistration(call)) return Number.POSITIVE_INFINITY;

    // `vi.hoisted(() => …)` runs when the file loads.
    if (mockCall(call, checker) !== undefined) continue;

    return setupHookAt(call, registration);
  }

  return Number.NEGATIVE_INFINITY;
}

/**
 * For a call given a callback: before the test (`-Infinity`) when it is a `beforeEach`/`beforeAll` hook of a
 * describe enclosing the test or of the file; never (`Infinity`) for anything else.
 */
function setupHookAt(call: ts.CallExpression, registration: ts.Node | undefined): number {
  const callee = skipParens(call.expression);

  if (!ts.isIdentifier(callee) || !runner.setup.has(runnerName(callee))) return Number.POSITIVE_INFINITY;
  // A setup hook runs before the tests of the describe it is in.
  let scope: ts.Node | undefined = call.parent;

  while (
    scope &&
    !(isFunctionLike(scope) && ts.isCallExpression(scope.parent) && describeRegistration(scope.parent))
  )
    scope = scope.parent;

  return !scope || (registration && contains(scope, registration))
    ? Number.NEGATIVE_INFINITY
    : Number.POSITIVE_INFINITY;
}

/**
 * Where a named helper of the test file runs (`function install() { … }`, `const install = () => { … }`): at its
 * earliest call that runs in the test, or before the test when it is registered as a setup hook (`beforeEach(install)`)
 * that applies to it; never when nothing that runs calls it.
 */
function helperRunsAt(
  current: ts.Node,
  fn: ts.Node,
  body: ts.Node,
  checker: ts.TypeChecker,
  seen: Set<ts.Node>,
): number {
  const name = ts.isFunctionDeclaration(current)
    ? current.name
    : ts.isVariableDeclaration(fn.parent) && fn.parent.initializer === fn && ts.isIdentifier(fn.parent.name)
      ? fn.parent.name
      : undefined;
  const symbol = name && checker.getSymbolAtLocation(name);

  if (!name || !symbol || seen.has(current)) return Number.POSITIVE_INFINITY;
  seen.add(current);
  const registration = body.parent?.parent;
  let earliest = Number.POSITIVE_INFINITY;

  for (const reference of referencesOf(symbol, body.getSourceFile(), checker)) {
    if (reference === name) continue;
    const parent = reference.parent;
    const at =
      ts.isCallExpression(parent) && parent.expression === reference
        ? handOffAt(parent, body, checker, seen)
        : ts.isCallExpression(parent) && parent.arguments.includes(reference)
          ? // Passed to a hook (`beforeEach(install)`): the hook must itself apply to the test.
            handOffAt(parent, body, checker, seen) === Number.NEGATIVE_INFINITY
            ? setupHookAt(parent, registration)
            : Number.POSITIVE_INFINITY
          : Number.POSITIVE_INFINITY;

    earliest = Math.min(earliest, at);
  }

  return earliest;
}

/**
 * What code reads, followed through the functions, components and values it names: globals (`document`, `fetch`,
 * and members of `window` or `globalThis` such as `monaco`), the members it accesses (by symbol, so `Math.log` is not
 * `console.log`), and the modules of the imports it uses. Writes (`window.monaco = …`) are not reads.
 */
interface Reach {
  globals: Set<string>;
  /** Members by their declaration (`memberKey`): an inherited member is the same one whatever the receiver's type. */
  members: Set<ts.Node | ts.Symbol>;
  modules: Set<string>;
}

function memberKey(symbol: ts.Symbol): ts.Node | ts.Symbol {
  return symbol.declarations?.[0] ?? symbol;
}

function routeReached(route: Route, reach: Reach): boolean {
  return route.kind === 'module'
    ? reach.modules.has(route.file)
    : route.kind === 'global'
      ? reach.globals.has(route.name)
      : reach.members.has(memberKey(route.symbol));
}

function isWritten(node: ts.Expression): boolean {
  const parent = node.parent;

  return (
    (ts.isBinaryExpression(parent) &&
      parent.left === node &&
      parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) ||
    ts.isDeleteExpression(parent)
  );
}

/**
 * Walk code from `starts`, following declarations it names: in project files with `followProject`, otherwise in
 * test code only (helpers), which is what the test itself does.
 */
function codeReach(starts: ts.Node[], ctx: Ctx, followProject: boolean): Reach {
  const { checker } = ctx;
  const reach: Reach = { globals: new Set(), members: new Set(), modules: new Set() };
  const visited = new Set<ts.Node>();
  const follow = (symbol: ts.Symbol | undefined, depth: number) => {
    for (const declaration of symbol?.declarations ?? []) {
      const sourceFile = declaration.getSourceFile();

      if (sourceFile.isDeclarationFile) continue;
      const inProject = ctx.projectSet.has(path.resolve(sourceFile.fileName));

      if (followProject ? inProject : !inProject && isTestCodeFile(sourceFile, ctx))
        visit(declaration, depth + 1);
    }
  };
  const visit = (start: ts.Node, depth: number) => {
    if (visited.has(start) || depth > 12) return;
    visited.add(start);

    // Types run nothing: their subtrees, and interfaces or type aliases, are not walked.
    const nodes: ts.Node[] = [];
    const collect = (node: ts.Node) => {
      if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
      nodes.push(node);
      ts.forEachChild(node, collect);
    };
    collect(start);

    for (const node of nodes) {
      // A module loaded on demand (`await import('mermaid')`) is used by the code that loads it.
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const specifier = literalString(node.arguments[0]);
        const file =
          specifier === undefined
            ? undefined
            : resolvedModuleFile(specifier, node.getSourceFile().fileName, ctx);

        if (file !== undefined) reach.modules.add(file);
        continue;
      }

      if (ts.isPropertyAccessExpression(node)) {
        if (isWritten(node)) continue;
        const member = checker.getSymbolAtLocation(node.name);

        if (member) {
          reach.members.add(memberKey(member));
          follow(member, depth);
        }
        const holder = unwrapExpression(node.expression);

        if (ts.isIdentifier(holder) && GLOBAL_HOLDERS.has(holder.text) && isGlobalIdentifier(holder, checker))
          reach.globals.add(node.name.text);
        continue;
      }

      if (!ts.isIdentifier(node)) continue;
      const parent = node.parent;

      if (
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node)
      )
        continue;
      let symbol = checker.getSymbolAtLocation(node);
      const declarations = symbol?.declarations ?? [];

      if (!symbol || declarations.length === 0) continue;

      if (declarations.every((declaration) => declaration.getSourceFile().isDeclarationFile)) {
        reach.globals.add(node.text);
        continue;
      }

      if (symbol.flags & ts.SymbolFlags.Alias) {
        let importNode: ts.Node | undefined = declarations[0];

        while (importNode && !ts.isImportDeclaration(importNode)) importNode = importNode.parent;
        const specifier =
          importNode && ts.isImportDeclaration(importNode)
            ? literalString(importNode.moduleSpecifier)
            : undefined;
        const file =
          specifier === undefined
            ? undefined
            : resolvedModuleFile(specifier, node.getSourceFile().fileName, ctx);

        if (file !== undefined) reach.modules.add(file);
        symbol = checker.getAliasedSymbol(symbol);
      }

      // A parameter or local of the code being walked adds nothing by itself.
      if (declarations.some((declaration) => contains(start, declaration))) continue;
      follow(symbol, depth);
    }
  };

  for (const start of starts) visit(start, 0);

  return reach;
}

/** Reach of a project symbol (`file#name`), from its declaration. */
const projectReachCache = new Map<string, Reach>();

function projectReach(symbol: string, ctx: Ctx): Reach {
  const cached = projectReachCache.get(symbol);

  if (cached) return cached;
  const index = symbol.lastIndexOf('#');
  const sourceFile =
    index > 0 ? ctx.program.getSourceFile(path.resolve(ctx.root, symbol.slice(0, index))) : undefined;
  const moduleSymbol = sourceFile && ctx.checker.getSymbolAtLocation(sourceFile);
  let exported = moduleSymbol
    ? ctx.checker.getExportsOfModule(moduleSymbol).find((item) => item.getName() === symbol.slice(index + 1))
    : undefined;

  if (exported && exported.flags & ts.SymbolFlags.Alias) exported = ctx.checker.getAliasedSymbol(exported);
  const name = symbol.slice(index + 1);
  // A symbol id names an export, a default export by its local name, or a member (`storeApi.saveLanguage` is
  // `storeApi.ts#saveLanguage`): find the declarations of that name in the file.
  const declarations =
    exported?.declarations ??
    (sourceFile ? descendants(sourceFile) : []).filter(
      (node) =>
        (ts.isFunctionDeclaration(node) ||
          ts.isClassDeclaration(node) ||
          ts.isVariableDeclaration(node) ||
          ts.isMethodDeclaration(node) ||
          ts.isPropertyAssignment(node) ||
          ts.isPropertyDeclaration(node)) &&
        node.name !== undefined &&
        ts.isIdentifier(node.name) &&
        node.name.text === name,
    );
  const reach = codeReach(declarations, ctx, true);
  projectReachCache.set(symbol, reach);

  return reach;
}

/**
 * What a test body does itself: the functions, globals and members it calls directly, and everything the helpers of
 * the test code it calls read. A route the test uses this way may be how the calls or writes it checks were made.
 */
function testSideReach(body: ts.Node | undefined, ctx: Ctx): Reach {
  const { checker } = ctx;
  const reach: Reach = { globals: new Set(), members: new Set(), modules: new Set() };

  if (!body) return reach;
  const helpers: ts.Node[] = [];

  for (const node of descendants(body)) {
    if (!ts.isCallExpression(node)) continue;
    const callee = unwrapExpression(node.expression);
    const named = ts.isPropertyAccessExpression(callee)
      ? callee.name
      : ts.isIdentifier(callee)
        ? callee
        : undefined;

    if (!named) continue;
    // What is called, not what its receiver or arguments compute (`expect(send)` does not call `send`).
    const base = ts.isPropertyAccessExpression(callee) ? unwrapExpression(callee.expression) : named;

    if (ts.isPropertyAccessExpression(callee)) {
      const member = checker.getSymbolAtLocation(callee.name);

      if (member) reach.members.add(memberKey(member));

      if (ts.isIdentifier(base) && GLOBAL_HOLDERS.has(base.text) && isGlobalIdentifier(base, checker))
        reach.globals.add(callee.name.text);
    }

    if (ts.isIdentifier(base)) {
      const baseSymbol = checker.getSymbolAtLocation(base);
      const declarations = baseSymbol?.declarations ?? [];

      if (
        base === named &&
        declarations.length > 0 &&
        declarations.every((item) => item.getSourceFile().isDeclarationFile)
      )
        reach.globals.add(base.text);
      let importNode: ts.Node | undefined =
        baseSymbol && baseSymbol.flags & ts.SymbolFlags.Alias ? declarations[0] : undefined;

      while (importNode && !ts.isImportDeclaration(importNode)) importNode = importNode.parent;
      const specifier =
        importNode && ts.isImportDeclaration(importNode)
          ? literalString(importNode.moduleSpecifier)
          : undefined;
      const file =
        specifier === undefined
          ? undefined
          : resolvedModuleFile(specifier, base.getSourceFile().fileName, ctx);

      if (file !== undefined) reach.modules.add(file);
    }
    let symbol = checker.getSymbolAtLocation(named);

    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);

    for (const declaration of symbol?.declarations ?? []) {
      const sourceFile = declaration.getSourceFile();

      if (
        !sourceFile.isDeclarationFile &&
        !ctx.projectSet.has(path.resolve(sourceFile.fileName)) &&
        isTestCodeFile(sourceFile, ctx) &&
        !contains(body, declaration)
      )
        helpers.push(declaration);
    }
  }
  const helped = codeReach(helpers, ctx, false);

  for (const item of helped.globals) reach.globals.add(item);

  for (const item of helped.members) reach.members.add(item);

  for (const item of helped.modules) reach.modules.add(item);

  return reach;
}

/** A module file for reports: relative to the root, or from the package name for a dependency. */
function moduleLabel(file: string, ctx: Ctx): string {
  const relative = toPosixRelative(ctx.root, file);
  const index = relative.lastIndexOf('node_modules/');

  return index < 0 ? relative : relative.slice(index + 'node_modules/'.length);
}

/**
 * How project code could reach a mock the test checks without being handed it: through a module the file mocks (an
 * import from it, its mock factory or a mocked function's result holding the mock), a global holding it
 * (`window.monaco`, `vi.stubGlobal`), or the global API a spy watches (`Element.prototype.scrollIntoView`).
 */
function mockRoutes(root: MockReference & { identifier: ts.Identifier }, ctx: Ctx): Route[] {
  const { checker } = ctx;
  const routes: Route[] = [];
  const moduleRoute = (file: string) => {
    if (!routes.some((route) => route.kind === 'module' && route.file === file))
      routes.push({ kind: 'module', file, label: `mocked module ${moduleLabel(file, ctx)}` });
  };
  const imported = mockedModuleOf(root.identifier, ctx);

  if (imported !== undefined) moduleRoute(imported);
  const source = root.identifier.getSourceFile();
  const declaration = root.symbol.valueDeclaration;
  // A local naming an export of a mocked module (`const render = vi.mocked(mermaid.render)`, `const send = api.send`).
  let alias =
    variableInitializer(declaration) && unwrapExpression(variableInitializer(declaration) as ts.Expression);

  if (alias && ts.isCallExpression(alias) && mockCall(alias, checker) !== undefined && alias.arguments[0])
    alias = unwrapExpression(alias.arguments[0]);

  while (alias && ts.isPropertyAccessExpression(alias)) alias = unwrapExpression(alias.expression);
  const aliased = alias && ts.isIdentifier(alias) ? mockedModuleOf(alias, ctx) : undefined;

  if (aliased !== undefined) moduleRoute(aliased);
  // A spy on a global object or prototype (`vi.spyOn(Element.prototype, 'scrollIntoView')`), kept in a local.
  const values = [
    ...(variableInitializer(declaration) ? [variableInitializer(declaration) as ts.Expression] : []),
    ...assignmentsTo(root.symbol, source, checker),
  ];

  for (const value of values) {
    let call = unwrapExpression(value);

    // `vi.spyOn(...).mockImplementation(...)` configures the spy and returns it.
    while (
      ts.isCallExpression(call) &&
      ts.isPropertyAccessExpression(call.expression) &&
      mockCall(call, checker) === undefined &&
      ts.isCallExpression(unwrapExpression(call.expression.expression))
    )
      call = unwrapExpression(call.expression.expression);

    if (!ts.isCallExpression(call) || mockCall(call, checker) !== 'spy') continue;
    const [object, nameNode] = call.arguments;
    const name = literalString(nameNode);
    let base = object && unwrapExpression(object);

    while (base && ts.isPropertyAccessExpression(base)) base = unwrapExpression(base.expression);

    if (
      !object ||
      name === undefined ||
      !base ||
      !ts.isIdentifier(base) ||
      !isGlobalIdentifier(base, checker)
    )
      continue;
    const member = checker.getTypeAtLocation(object).getProperty(name);

    if (member)
      routes.push({
        kind: 'member',
        symbol: member,
        label: `spied ${object.getText()}.${name}`,
        handOffs: [value],
      });
  }

  for (const holder of fileMockHolders(source, ctx))
    if (holdsMockRoot(holder.value, root, checker)) {
      if (holder.module !== undefined)
        routes.push({
          kind: 'module',
          file: holder.module,
          label: `mocked module ${moduleLabel(holder.module, ctx)}`,
          ...(holder.hoisted ? {} : { handOffs: [holder.node] }),
        });

      if (holder.global !== undefined)
        routes.push({
          kind: 'global',
          name: holder.global,
          label: `global ${holder.global}`,
          handOffs: [holder.node],
        });
    }

  return routes;
}

/** Project symbols exported by the module a `vi.mock(specifier)` call replaces. */
function moduleExports(argument: ts.Expression | undefined, ctx: Ctx): string[] {
  if (!argument) return [];
  let specifierNode = skipParens(argument);

  if (
    ts.isCallExpression(specifierNode) &&
    specifierNode.expression.kind === ts.SyntaxKind.ImportKeyword &&
    specifierNode.arguments[0]
  )
    specifierNode = specifierNode.arguments[0];
  const specifier = literalString(specifierNode);

  if (specifier === undefined) return [];
  const resolved = ts.resolveModuleName(specifier, ctx.file, ctx.compilerOptions, ts.sys).resolvedModule;
  const sourceFile = resolved && ctx.program.getSourceFile(resolved.resolvedFileName);
  const moduleSymbol = sourceFile && ctx.checker.getSymbolAtLocation(sourceFile);

  if (!moduleSymbol) return [];

  return ctx.checker
    .getExportsOfModule(moduleSymbol)
    .map((item) => projectSymbolId(item, ctx.checker, ctx.projectSet, ctx.root))
    .filter((id): id is string => id !== undefined);
}

/**
 * A mock applies to a test when it is inside that test's body, is a hoisted `vi.mock`, or sits
 * outside every test body (module level or a describe/hook) within describes enclosing the test.
 */
function mockApplies(
  mock: MockRecord,
  registrationCall: ts.CallExpression,
  callback: ts.Node | undefined,
): boolean {
  if (mock.fileWide) return true;

  if (callback && contains(callback, mock.node)) return true;

  for (let current: ts.Node | undefined = mock.node.parent; current; current = current.parent) {
    if (!ts.isCallExpression(current)) continue;
    const test = testRegistration(current);

    if (test?.callback && isFunction(test.callback) && contains(test.callback, mock.node)) return false;
    const suite = describeRegistration(current);

    if (suite?.callback && contains(suite.callback, mock.node) && !contains(suite.callback, registrationCall))
      return false;
  }

  return true;
}

function isAssertionCountCall(node: ts.CallExpression): boolean {
  return (
    ts.isPropertyAccessExpression(node.expression) &&
    ['assertions', 'hasAssertions'].includes(node.expression.name.text)
  );
}

/** Values an assertion compares: the expect subject plus matcher arguments, or assert.* arguments. */
function comparedValues(assertion: ts.CallExpression): ts.Expression[] {
  const values = [...assertion.arguments];

  if (!isExpectCall(assertion)) {
    const resolved = nodeAssertCall(assertion);

    if (resolved === undefined) return values;

    if (resolved.via === 'call') return nodeAssertCompared(resolved.name, values.slice(1));

    if (resolved.via === 'apply') {
      // `.apply(thisArg, [a, b, message])`: the elements of a literal array, also through a `const` holding one
      // (`const args = [a, b]; equal.apply(null, args)`); any other value hides the positions.
      const list = values[1] && constArrayLiteral(values[1]);

      return list !== undefined && ts.isArrayLiteralExpression(list)
        ? nodeAssertCompared(resolved.name, [...list.elements])
        : values;
    }

    return nodeAssertCompared(resolved.name, values);
  }
  let current: ts.Node = assertion;

  while (ts.isPropertyAccessExpression(current.parent) && current.parent.expression === current)
    current = current.parent;

  if (current !== assertion && ts.isCallExpression(current.parent) && current.parent.expression === current)
    values.push(...current.parent.arguments);

  return values;
}

/** Whether a node only wraps an expression without changing its value: parentheses and type assertions. */
function valueWrapper(
  node: ts.Node,
): node is
  | ts.ParenthesizedExpression
  | ts.AsExpression
  | ts.SatisfiesExpression
  | ts.NonNullExpression
  | ts.TypeAssertion {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isTypeAssertionExpression(node)
  );
}

/** An expression without the parentheses and type assertions around it (`(args as [number, number])`). */
function skipValueWrappers(expression: ts.Expression): ts.Expression {
  let current = expression;

  while (valueWrapper(current)) current = current.expression;

  return current;
}

/**
 * An expression as an array literal: itself when it is one, or the array literal a `const` it names holds when the
 * array is not changed anywhere (every use of the name is `.apply`'s arguments, which only reads them). Otherwise the
 * expression as it is. Parentheses and type assertions are seen through.
 */
function constArrayLiteral(expression: ts.Expression): ts.Expression {
  const value = skipValueWrappers(expression);

  if (!ts.isIdentifier(value) || runnerChecker === undefined) return value;
  const symbol = runnerChecker.getSymbolAtLocation(value);
  const declaration = symbol?.valueDeclaration;
  const initializer =
    declaration && ts.isVariableDeclaration(declaration) && declaration.initializer
      ? skipValueWrappers(declaration.initializer)
      : undefined;

  if (
    declaration === undefined ||
    !ts.isVariableDeclaration(declaration) ||
    !ts.isIdentifier(declaration.name) ||
    (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) === 0 ||
    initializer === undefined ||
    !ts.isArrayLiteralExpression(initializer)
  )
    return value;
  const checker = runnerChecker;
  // Every other use only reads it as `.apply`'s arguments: a call, a member write or a method could change it.
  const readOnly = descendants(declaration.getSourceFile()).every((node) => {
    if (!ts.isIdentifier(node) || node === declaration.name || node.text !== value.text) return true;

    if (checker.getSymbolAtLocation(node) !== symbol) return true;
    let use: ts.Node = node;

    while (valueWrapper(use.parent)) use = use.parent;
    const parent = use.parent;

    // Only the `args` of `Function.prototype.apply` on a node:assert function, which reads them: any other call
    // (`Reflect.apply(fn, args, [])`, which takes the array as `this`, another function's `.apply`) may change it.
    return (
      ts.isCallExpression(parent) &&
      parent.arguments[1] === use &&
      ts.isPropertyAccessExpression(skipParens(parent.expression)) &&
      (skipParens(parent.expression) as ts.PropertyAccessExpression).name.text === 'apply' &&
      nodeAssertCall(parent)?.via === 'apply'
    );
  });

  return readOnly ? initializer : value;
}

/** node:assert functions that compare their first two arguments and take a message third. */
const NODE_ASSERT_PAIRS = new Set([
  'equal',
  'strictEqual',
  'deepEqual',
  'deepStrictEqual',
  'notEqual',
  'notStrictEqual',
  'notDeepEqual',
  'notDeepStrictEqual',
  'match',
  'doesNotMatch',
  'partialDeepStrictEqual',
]);
/** node:assert functions that check their first argument and take a message second. */
const NODE_ASSERT_SINGLE = new Set(['ok', 'ifError']);
/** node:assert functions that run (or await) their first argument, with an error validator or a message after it. */
const NODE_ASSERT_RUNNING = new Set(['throws', 'rejects', 'doesNotThrow', 'doesNotReject']);

/**
 * The node:assert function an assertion calls (`equal` for `assert.equal`, `eq` imported as `strictEqual`, `ok` for
 * the module itself or its `strict`), also through the test context (`t.assert.equal`); undefined for any other call.
 */
function nodeAssertName(call: ts.CallExpression): string | undefined {
  return nodeAssertCall(call)?.name;
}

/** Members of node:assert (and of a test context's `assert`) that are not assertions: classes, and `bind`. */
const NODE_ASSERT_NON_ASSERTIONS = new Set(['AssertionError', 'Assert', 'CallTracker', 'bind']);

/**
 * The node:assert assertion a call runs and how its arguments are passed: `direct`, through `.call(thisArg, ...)`
 * or through `.apply(thisArg, args)`. Undefined for a call that runs none: a class (`AssertionError`), a function
 * made by `.bind`, or anything not bound to node:assert or a test context's `assert`. A member that is not known
 * (a newer assertion, `t.assert.called`) counts, with all its arguments compared: wrongly calling a test empty is
 * worse than leaving it unmeasured.
 */
function nodeAssertCall(
  call: ts.CallExpression,
): { name: string; via: 'direct' | 'call' | 'apply' } | undefined {
  // Only for a runner whose assertions are node:assert; chai's `assert` (Vitest) keeps all its arguments.
  if (runner.assertModules.size === 0) return undefined;
  const callee = skipParens(call.expression);
  const root = rootIdentifierNode(callee);
  // `require('node:assert').equal(a, b)`, `require('node:assert')(x)`: the module required where it is called.
  let start: ts.Expression = callee;

  while (ts.isPropertyAccessExpression(start) || ts.isElementAccessExpression(start))
    start = skipParens(start.expression);
  const inline =
    ts.isCallExpression(start) && runner.assertModules.has(requiredModule(start) ?? '')
      ? { declaration: start, exported: '*' }
      : undefined;

  if (root === undefined && inline === undefined) return undefined;
  const path = readMembers(callee);
  let base: string;
  let extra: string[];
  const binding = inline ?? (root ? assertModuleBinding(root) : undefined);

  if (binding !== undefined) {
    if (MODULE_ITSELF.has(binding.exported)) {
      const members = moduleMembers(path);
      base = members[0] ?? 'ok';
      extra = members.slice(1);
    } else {
      base = binding.exported;
      extra = path;
    }
  } else if (
    runnerChecker !== undefined &&
    root !== undefined &&
    path[0] === 'assert' &&
    path[1] !== undefined &&
    isTestContext(root, runnerChecker)
  ) {
    // `t.assert.equal(...)`, `t.assert.called(fn)`: the test context's assertions.
    base = path[1];
    extra = path.slice(2);
  } else {
    // A member destructured from the context (`({ assert }) => assert.equal(…)`, `({ assert: { equal } })`): read as
    // `t.assert.equal(…)`.
    const destructured =
      runnerChecker !== undefined && root !== undefined ? contextMemberPath(root, runnerChecker) : undefined;
    const full = destructured ? [...destructured, ...path] : undefined;

    if (full?.[0] !== 'assert' || full[1] === undefined) return undefined;
    base = full[1];
    extra = full.slice(2);
  }

  // A member read by a computed key (`assert[name](...)`) may be any assertion: all its arguments are compared.
  if (base === COMPUTED_MEMBER || extra.includes(COMPUTED_MEMBER))
    return { name: UNKNOWN_EXPORT, via: 'direct' };

  if (NODE_ASSERT_NON_ASSERTIONS.has(base)) return undefined;

  if (extra.length === 0) return { name: base, via: 'direct' };
  const last = extra.at(-1) as string;

  if (last === 'bind') return undefined;

  if (extra.length === 1 && (last === 'call' || last === 'apply')) return { name: base, via: last };

  return { name: UNKNOWN_EXPORT, via: 'direct' };
}

/**
 * The arguments of a node:assert call that hold what it checks, without its message (`equal(actual, expected,
 * message)`): a message is shown when the check fails, and asserts nothing. After the function of `throws` and the
 * like, only an error validator (an object, a function or class written inline, a regular expression) is checked; a
 * string or any other value may be the message. Unknown functions keep all their arguments.
 */
function nodeAssertCompared(name: string, values: ts.Expression[]): ts.Expression[] {
  // After a spread the positions of the arguments are unknown: none is taken for a message.
  if (values.some(ts.isSpreadElement)) return values;

  if (NODE_ASSERT_PAIRS.has(name)) return values.slice(0, 2);

  if (NODE_ASSERT_SINGLE.has(name)) return values.slice(0, 1);

  if (name === 'fail') return [];

  if (!NODE_ASSERT_RUNNING.has(name)) return values;
  const second = values[1];

  // Only a message is left out; a validator (or anything that may be one) is checked.
  return second !== undefined && isAssertMessage(second) ? values.slice(0, 1) : values.slice(0, 2);
}

/**
 * Whether the argument after the function of `throws` and the like is a message rather than an error validator: a
 * string or template literal, or a constant holding one. Anything else (an object, a regular expression, a class,
 * a function, a call, a value that cannot be read) may be a validator and is not taken for a message.
 */
function isAssertMessage(argument: ts.Expression, depth = 0): boolean {
  const value = skipParens(argument);

  if (ts.isStringLiteralLike(value) || ts.isTemplateExpression(value)) return true;

  // Calls known to return a string: `String(x)`, `x.toString()`, `xs.join(', ')`, `JSON.stringify(x)`.
  if (ts.isCallExpression(value)) {
    const callee = skipParens(value.expression);

    return (
      (ts.isIdentifier(callee) && callee.text === 'String') ||
      (ts.isPropertyAccessExpression(callee) &&
        (callee.name.text === 'toString' ||
          callee.name.text === 'join' ||
          (callee.name.text === 'stringify' &&
            ts.isIdentifier(callee.expression) &&
            callee.expression.text === 'JSON')))
    );
  }

  if (!ts.isIdentifier(value) || runnerChecker === undefined || depth > 10) return false;
  const declaration = runnerChecker.getSymbolAtLocation(value)?.valueDeclaration;

  return (
    declaration !== undefined &&
    ts.isVariableDeclaration(declaration) &&
    (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0 &&
    declaration.initializer !== undefined &&
    isAssertMessage(declaration.initializer, depth + 1)
  );
}

/** Literals, and `const` bindings initialised with constants, recursively. */
function isCompileTimeConstant(node: ts.Expression, checker: ts.TypeChecker, depth = 0): boolean {
  if (depth > 20) return false;
  const expression = skipParens(node);

  if (literalArgument(expression) !== null) return true;

  if (ts.isNoSubstitutionTemplateLiteral(expression) || ts.isRegularExpressionLiteral(expression))
    return true;

  if (ts.isPrefixUnaryExpression(expression))
    return isCompileTimeConstant(expression.operand, checker, depth + 1);

  if (ts.isArrayLiteralExpression(expression))
    return expression.elements.every(
      (element) => !ts.isSpreadElement(element) && isCompileTimeConstant(element, checker, depth + 1),
    );

  if (ts.isObjectLiteralExpression(expression))
    return expression.properties.every(
      (property) =>
        ts.isPropertyAssignment(property) &&
        !ts.isComputedPropertyName(property.name) &&
        isCompileTimeConstant(property.initializer, checker, depth + 1),
    );

  if (ts.isIdentifier(expression)) {
    if (expression.text === 'undefined') return true;
    const declaration = checker.getSymbolAtLocation(expression)?.valueDeclaration;

    return Boolean(
      declaration &&
        ts.isVariableDeclaration(declaration) &&
        ts.isVariableDeclarationList(declaration.parent) &&
        declaration.parent.flags & ts.NodeFlags.Const &&
        declaration.initializer &&
        isCompileTimeConstant(declaration.initializer, checker, depth + 1) &&
        !mayBeChanged(expression, declaration.initializer, checker),
    );
  }

  return false;
}

/**
 * Whether the array or object a `const` holds may change after it is created: a method is called on it
 * (`result.push(x)`), one of its elements or properties is assigned, or it is passed to a function, which may do
 * either. Such a value is not a compile-time constant even though its initializer is a literal.
 */
function mayBeChanged(
  identifier: ts.Identifier,
  initializer: ts.Expression,
  checker: ts.TypeChecker,
): boolean {
  const value = skipParens(initializer);

  if (!ts.isArrayLiteralExpression(value) && !ts.isObjectLiteralExpression(value)) return false;
  const symbol = checker.getSymbolAtLocation(identifier);

  return descendants(identifier.getSourceFile()).some((node) => {
    if (!ts.isIdentifier(node) || node === identifier || checker.getSymbolAtLocation(node) !== symbol)
      return false;
    let use: ts.Node = node;

    while (ts.isParenthesizedExpression(use.parent)) use = use.parent;
    const parent = use.parent;

    // Passing it to an assertion (`expect(x)`, `.toEqual(x)`, `assert.equal(x, ...)`) only reads it.
    if (ts.isCallExpression(parent) && isAssertionChainCall(parent)) return false;

    if (
      (ts.isCallExpression(parent) || ts.isNewExpression(parent)) &&
      parent.arguments?.includes(use as ts.Expression)
    )
      return true;

    if (
      (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
      parent.expression === use
    ) {
      const outer = parent.parent;

      return (
        (ts.isCallExpression(outer) && outer.expression === parent) ||
        (ts.isBinaryExpression(outer) &&
          outer.left === parent &&
          outer.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          outer.operatorToken.kind <= ts.SyntaxKind.LastAssignment) ||
        ts.isDeleteExpression(outer)
      );
    }

    return false;
  });
}

/** `expect(...)`, `assert...(...)` or a matcher chained on them (`expect(a).not.toEqual(b)`). */
function isAssertionChainCall(call: ts.CallExpression): boolean {
  let current: ts.Expression = call;

  while (
    ts.isCallExpression(current) ||
    ts.isPropertyAccessExpression(current) ||
    ts.isElementAccessExpression(current)
  ) {
    if (ts.isCallExpression(current) && (isExpectCall(current) || isAssertCall(current))) return true;
    current = current.expression;
  }

  return false;
}

function skipParens(node: ts.Expression): ts.Expression {
  let current = node;

  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isNonNullExpression(current)
  )
    current = current.expression;

  return current;
}

function nondeterminismFor(node: ts.Node, fakeTimers: boolean): string[] {
  const text = node.getText();

  if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return [];
  const values: string[] = [];

  if (text.includes('Math.random')) values.push('Math.random');

  if (text.includes('Date.now')) values.push('Date.now');

  if (ts.isNewExpression(node) && text.startsWith('new Date') && node.arguments?.length === 0)
    values.push('new Date()');

  if (text.includes('crypto.randomUUID')) values.push('crypto.randomUUID');

  if (!fakeTimers && /\b(setTimeout|setInterval|setImmediate|queueMicrotask)\s*\(/.test(text))
    values.push('timer');

  return values;
}

function callsHelperWithAssertion(
  body: ts.Node | undefined,
  source: ts.SourceFile,
  checker?: ts.TypeChecker,
): boolean {
  if (!body) return false;
  const names = new Set<string>();
  // A call in a subtest that is skipped or a todo gates nothing.
  const notGating = checker ? skippedSubtestBodies(body, checker).skipped : [];

  for (const node of descendants(body))
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      !notGating.some((fn) => contains(fn, node))
    )
      names.add(node.expression.text);
  let found = false;
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name && names.has(node.name.text)) {
      found ||= descendants(node).some(
        (child) => ts.isCallExpression(child) && (isExpectCall(child) || isAssertCall(child)),
      );
    }

    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      names.has(node.name.text) &&
      node.initializer
    ) {
      found ||= descendants(node.initializer).some(
        (child) => ts.isCallExpression(child) && (isExpectCall(child) || isAssertCall(child)),
      );
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(source, visit);

  return found;
}

/**
 * Function declarations of the file (`function f(...)`, or the declaration of `const f = (...) =>`) mapped to the
 * parameter positions that the subject of one of their assertions refers to, without comparing it with itself.
 */
const assertingHelpersCache = new WeakMap<ts.SourceFile, Map<ts.Node, Set<number>>>();

function assertingHelpers(source: ts.SourceFile): Map<ts.Node, Set<number>> {
  const cached = assertingHelpersCache.get(source);
  if (cached) return cached;
  const helpers = new Map<ts.Node, Set<number>>();
  const names = (node: ts.Node) =>
    new Set([node, ...descendants(node)].filter(ts.isIdentifier).map((identifier) => identifier.text));
  const record = (declaration: ts.Node, fn: ts.SignatureDeclaration & { body?: ts.Node }) => {
    if (!fn.body) return;
    const params = fn.parameters.map((p) => (ts.isIdentifier(p.name) ? p.name.text : undefined));
    const positions = new Set<number>();
    for (const child of descendants(fn.body)) {
      if (!ts.isCallExpression(child) || !(isExpectCall(child) || isAssertCall(child))) continue;
      if (isAssertionCountCall(child)) continue;
      const [subject, ...expected] = comparedValues(child);
      if (!subject) continue;
      const inSubject = names(subject);
      const inExpected = new Set(expected.flatMap((value) => [...names(value)]));
      params.forEach((param, index) => {
        // Comparing a parameter with itself (`expect(v).toBe(v)`) always holds and asserts nothing.
        if (param !== undefined && inSubject.has(param) && !inExpected.has(param)) positions.add(index);
      });
    }
    if (positions.size > 0) helpers.set(declaration, positions);
  };
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name) record(node, node);
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      isFunction(node.initializer)
    )
      record(node, node.initializer);
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(source, visit);
  assertingHelpersCache.set(source, helpers);
  return helpers;
}

/** Names chained on an assertion: `expect(x).not.toThrow(e)` gives `not`, `toThrow`. */
function matcherNames(
  assertion: ts.CallExpression,
  // Only the members that are called (`toThrow` in `expect(fn).not.toThrow()`), not those only read.
  calledOnly = false,
): string[] {
  const names: string[] = [];

  for (let current: ts.Node = assertion; ; ) {
    const parent = current.parent;

    if (ts.isPropertyAccessExpression(parent) && parent.expression === current) {
      if (!calledOnly || (ts.isCallExpression(parent.parent) && parent.parent.expression === parent))
        names.push(parent.name.text);
      current = parent;
    } else if (ts.isCallExpression(parent) && parent.expression === current) current = parent;
    else if (ts.isAwaitExpression(parent)) current = parent;
    else return names;
  }
}

/** Whether a file renders JSX with a runtime inside the project: an `@jsxImportSource` pragma with a relative path. */
function projectJsxRuntime(source: ts.SourceFile): boolean {
  return /@jsxImportSource\s+\.{1,2}(?:[\\/]\S*)?(?:\s|\*)/.test(source.text.slice(0, 2000));
}

/** The function a local `const name = () => ...` (or `function name() {}`) of this file holds. */
function localFunction(value: ts.Expression, checker: ts.TypeChecker): ts.Node | undefined {
  if (!ts.isIdentifier(value)) return undefined;
  const declaration = checker.getSymbolAtLocation(value)?.valueDeclaration;

  if (!declaration || declaration.getSourceFile() !== value.getSourceFile()) return undefined;
  const fn =
    ts.isVariableDeclaration(declaration) && declaration.initializer
      ? skipParens(declaration.initializer)
      : declaration;

  return isFunctionLike(fn) ? fn : undefined;
}

/** Assertion methods of a test context object, as AVA and tap name them, plus Vitest's `context.expect`. */
const CONTEXT_ASSERTIONS = new Set([
  'is',
  'not',
  'true',
  'false',
  'truthy',
  'falsy',
  'deepEqual',
  'notDeepEqual',
  'like',
  'notLike',
  'throws',
  'throwsAsync',
  'notThrows',
  'notThrowsAsync',
  'regex',
  'notRegex',
  'assert',
  'ok',
  'notOk',
  'equal',
  'notEqual',
  'strictEqual',
  'notStrictEqual',
  'same',
  'notSame',
  'match',
  'expect',
]);

/**
 * `t.is(a, b)` or `ctx.expect(a)` where `t`/`ctx` is the test callback's first parameter, or a method of its
 * `assert` object (`t.assert.equal(a, b)`, the test context of Node's test runner).
 */
function isContextAssertion(
  node: ts.CallExpression,
  parameters: ReadonlySet<ts.Symbol | undefined>,
  checker: ts.TypeChecker,
) {
  const callee = node.expression;

  if (parameters.size === 0 || !ts.isPropertyAccessExpression(callee)) return false;
  const holder = callee.expression;
  const isContext = (identifier: ts.Identifier) => {
    const symbol = checker.getSymbolAtLocation(identifier);

    return (
      symbol !== undefined &&
      parameters.has(symbol) &&
      !symbolWritten(symbol, identifier.getSourceFile(), checker)
    );
  };

  // `t.is(…)`, and Vitest's `ctx.expect(…)` (the runner's `expect` read from the context).
  if (ts.isIdentifier(holder))
    return (
      (CONTEXT_ASSERTIONS.has(callee.name.text) || runner.expect.has(callee.name.text)) && isContext(holder)
    );

  // `t.assert.equal(...)`, `t.assert.called(fn)` and members not known yet; never `t.assert.bind`.
  return (
    !NODE_ASSERT_NON_ASSERTIONS.has(callee.name.text) &&
    ts.isPropertyAccessExpression(holder) &&
    holder.name.text === 'assert' &&
    ts.isIdentifier(holder.expression) &&
    isContext(holder.expression)
  );
}

/**
 * The test context `outer` and the contexts of the subtests registered through it, at any depth: the first parameter
 * of the callback given to `t.test(name, child => { ... })` (Node's test runner, tap).
 */
function subtestContexts(
  outer: ts.Symbol,
  nodes: readonly ts.Node[],
  checker: ts.TypeChecker,
): Set<ts.Symbol> {
  const contexts = new Set([outer]);

  // `descendants` lists a call before the callbacks inside it, so a parent's context is known before its subtests'.
  for (const node of nodes) {
    if (
      !ts.isCallExpression(node) ||
      !ts.isPropertyAccessExpression(node.expression) ||
      node.expression.name.text !== 'test' ||
      !ts.isIdentifier(node.expression.expression)
    )
      continue;
    const holder = checker.getSymbolAtLocation(node.expression.expression);

    if (holder === undefined || !contexts.has(holder)) continue;
    const callback = node.arguments.findLast((argument) => isFunction(skipParens(argument)));
    const parameter = callback
      ? (skipParens(callback) as ts.FunctionLikeDeclaration).parameters[0]
      : undefined;
    const symbol =
      parameter && ts.isIdentifier(parameter.name) ? checker.getSymbolAtLocation(parameter.name) : undefined;

    if (symbol) contexts.add(symbol);
  }

  return contexts;
}

const TYPE_CHECK_NAMES = /\b(?:Expect|Equal|IsEqual|IsExact|AssertTrue|AssertFalse|AssertEqual|Assert)\b/;

/** A type alias that states a type check, or a call with type arguments to an assert/expect helper. */
function hasTypeOnlyCheck(body: ts.Node): boolean {
  // A body that only declares functions and types, and runs none of them, checks that they compile.
  if (
    ts.isBlock(body) &&
    body.statements.length > 0 &&
    body.statements.every(
      (statement) =>
        ts.isFunctionDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement),
    )
  )
    return true;

  return descendants(body).some(
    (node) =>
      (ts.isTypeAliasDeclaration(node) && TYPE_CHECK_NAMES.test(node.type.getText())) ||
      (ts.isCallExpression(node) &&
        node.typeArguments !== undefined &&
        node.typeArguments.length > 0 &&
        /(?:assert|expect)/i.test(calleeName(node.expression)) &&
        // `assertEqual<A, B>(true)` checks types; `expectValue<number>(calculate())` checks a runtime value.
        node.arguments.every((argument) => literalArgument(skipParens(argument)) !== null)),
  );
}

function calleeName(expression: ts.Expression): string {
  return ts.isPropertyAccessExpression(expression)
    ? expression.name.text
    : ts.isIdentifier(expression)
      ? expression.text
      : '';
}

/**
 * Whether a test is registered inside a function other than a describe, test or hook callback (a shared suite such
 * as `export const renderTest = (getEnv) => { ... }`, or `runTest(name, fn, cases)`), and its body uses a parameter of
 * that function or a value declared in it.
 */
function usesSuiteParameters(
  registrationCall: ts.CallExpression,
  body: ts.Node,
  checker: ts.TypeChecker,
): boolean {
  let suite: ts.Node | undefined;

  for (
    let current: ts.Node = registrationCall.parent;
    current && !ts.isSourceFile(current);
    current = current.parent
  ) {
    if (!isFunctionLike(current)) continue;
    const call = current.parent;
    const registers =
      ts.isCallExpression(call) &&
      call.arguments.includes(current as ts.Expression) &&
      (describeRegistration(call) !== undefined ||
        testRegistration(call) !== undefined ||
        runner.hooks.has(runnerExport(call.expression)?.name ?? ''));

    if (!registers) {
      suite = current;
      break;
    }
  }

  if (!suite || !isFunctionLike(suite)) return false;
  // The suite's parameters, and the locals of the suite set from them (`const { css } = getEnv()`, or assigned in a
  // hook: `({ css } = getEnv())`), are what its caller supplies.
  const supplied = new Set<ts.Symbol>();

  for (const parameter of suite.parameters)
    for (const identifier of bindingIdentifiers(parameter.name)) {
      const symbol = checker.getSymbolAtLocation(identifier);
      if (symbol) supplied.add(symbol);
    }
  const refersToSupplied = (node: ts.Node) =>
    [node, ...descendants(node)].some((item) => {
      if (!ts.isIdentifier(item)) return false;
      const symbol = checker.getSymbolAtLocation(item);

      return symbol !== undefined && supplied.has(symbol);
    });

  for (let changed = true; changed; ) {
    changed = false;

    for (const node of descendants(suite)) {
      let targets: ts.Identifier[] = [];

      if (ts.isVariableDeclaration(node) && node.initializer && refersToSupplied(node.initializer))
        targets = bindingIdentifiers(node.name);
      else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        refersToSupplied(node.right)
      )
        targets = [node.left, ...descendants(node.left)].filter(ts.isIdentifier);

      for (const identifier of targets) {
        // In `({ css } = getEnv())` the shorthand names the variable assigned, not the property.
        const symbol = ts.isShorthandPropertyAssignment(identifier.parent)
          ? checker.getShorthandAssignmentValueSymbol(identifier.parent)
          : checker.getSymbolAtLocation(identifier);
        const declaration = symbol?.valueDeclaration;

        if (symbol && declaration && contains(suite, declaration) && !supplied.has(symbol)) {
          supplied.add(symbol);
          changed = true;
        }
      }
    }
  }

  return refersToSupplied(body);
}

/**
 * The test runner's type-level checks (`expectTypeOf`, `assertType`), which compare types at compile time and do
 * nothing when the test runs.
 */
function isTypeLevelAssertion(node: ts.CallExpression): boolean {
  const root = rootIdentifier(node.expression);

  return root !== undefined && runner.typeLevel.has(root);
}

/** `expect(...)`, and the test runner's type-level checks (`expectTypeOf(...)`, `assertType(...)`). */
function isExpectCall(node: ts.CallExpression): boolean {
  const root = rootIdentifierNode(node.expression);

  if (root === undefined) return false;

  // `expect = fake` anywhere: it may hold anything.
  if (nameRebound(root)) return false;

  // A global the file may have rebound in a way not followed (the global object handed on): not known.
  if (globalMaybeRebound(root)) return false;

  // The runner's global or import of that name, or a fixed local standing for it (`const check = expect`,
  // `const { expect: check } = runner`); a local of the same name (`const expect = fake`, a parameter, a `catch`
  // binding) is not.
  const name = runner.expect.has(root.text) || runner.typeLevel.has(root.text) ? root.text : boundAs(root);

  if (
    name !== undefined &&
    (runner.expect.has(name) || runner.typeLevel.has(name)) &&
    assertionBinding(root) === 'runner'
  )
    return true;

  // `expect` destructured from the test context under another name (`(row, { expect: check }) => check(x)`).
  const destructured = runnerChecker ? contextMemberPath(root, runnerChecker) : undefined;

  return destructured?.length === 1 && runner.expect.has(destructured[0] as string);
}

/**
 * The name a fixed local stands for: the name a `const` alias holds (`const check = expect`), or the member a
 * destructuring takes (`const { expect: check } = runner`). Undefined for anything else.
 */
function boundAs(identifier: ts.Identifier): string | undefined {
  const declaration = runnerChecker?.getSymbolAtLocation(identifier)?.valueDeclaration;
  const declared = declaration && ts.getNameOfDeclaration(declaration);

  if (
    !declaration ||
    !runnerChecker ||
    !declared ||
    !ts.isIdentifier(declared) ||
    !bindingFixed(declared, runnerChecker)
  )
    return undefined;

  if (ts.isVariableDeclaration(declaration) && declaration.initializer) {
    const value = skipValueWrappers(declaration.initializer);

    // `const check = expect`, also through more `const` aliases (`const alias = runnerExpect; const check = alias`).
    if (ts.isIdentifier(value)) return aliasEndName(value) ?? value.text;

    // `const check = runner.expect`, `runner['expect']`: the member read (whose holder `assertionBinding` judges).
    if (ts.isPropertyAccessExpression(value)) return value.name.text;

    return ts.isElementAccessExpression(value) && ts.isStringLiteralLike(value.argumentExpression)
      ? value.argumentExpression.text
      : undefined;
  }

  if (
    ts.isBindingElement(declaration) &&
    ts.isObjectBindingPattern(declaration.parent) &&
    !declaration.dotDotDotToken
  ) {
    const key = declaration.propertyName ?? declaration.name;

    return ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : undefined;
  }

  return undefined;
}

/**
 * The member of a package's namespace a name is bound to, destructured (`const { expect } = runner`) or read
 * (`const expect = runner.expect`, `runner['expect']`), with `import * as runner from 'vitest'`, also through a `const`
 * alias of the namespace: `runner` when the member is one of the runner's assertion names and neither the name nor the
 * namespace is ever written again, `unknown` when the namespace or the member is not shown to be such, and undefined
 * when what it is taken from is not a namespace import at all (a local object).
 */
function namespaceMember(declaration: ts.Declaration, depth = 0): 'runner' | 'unknown' | undefined {
  let initializer: ts.Expression | undefined;
  let key: ts.Node | undefined;

  if (ts.isBindingElement(declaration)) {
    const holder = declaration.parent.parent;

    if (
      !ts.isObjectBindingPattern(declaration.parent) ||
      declaration.dotDotDotToken ||
      !ts.isVariableDeclaration(holder) ||
      !holder.initializer
    )
      return undefined;
    initializer = holder.initializer;
    key = declaration.propertyName ?? declaration.name;
  } else if (ts.isVariableDeclaration(declaration) && declaration.initializer) {
    const read = skipValueWrappers(declaration.initializer);

    if (ts.isPropertyAccessExpression(read)) {
      initializer = read.expression;
      key = read.name;
    } else if (ts.isElementAccessExpression(read)) {
      initializer = read.expression;
      // Only a literal key names the member; a computed one (`runner[name]`) may be any, so it is not known.
      key = ts.isStringLiteralLike(read.argumentExpression) ? read.argumentExpression : undefined;
    } else return undefined;
  } else return undefined;
  const source = skipValueWrappers(initializer);
  const name = ts.getNameOfDeclaration(declaration);

  if (!ts.isIdentifier(source) || runnerChecker === undefined) return undefined;
  const namespace = (identifier: ts.Identifier, level: number): 'package' | 'other' | undefined => {
    // A binding of the namespace, or an alias of it, written anywhere: not known.
    if (nameRebound(identifier)) return 'other';
    const target = runnerChecker?.getSymbolAtLocation(identifier)?.declarations?.[0];

    if (target && ts.isNamespaceImport(target)) {
      const from = ts.findAncestor(target, ts.isImportDeclaration);

      return from && ts.isStringLiteral(from.moduleSpecifier) && !/^[./]/.test(from.moduleSpecifier.text)
        ? 'package'
        : 'other';
    }

    if (
      target &&
      ts.isVariableDeclaration(target) &&
      target.initializer &&
      ts.isIdentifier(skipValueWrappers(target.initializer)) &&
      (ts.getCombinedNodeFlags(target) & ts.NodeFlags.Const) !== 0
    )
      return level < ALIAS_DEPTH
        ? namespace(skipValueWrappers(target.initializer) as ts.Identifier, level + 1)
        : 'other';

    return undefined;
  };
  const kind = namespace(source, depth);

  if (kind === undefined) return undefined;
  const member = key && (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) ? key.text : undefined;
  const fixed = name !== undefined && ts.isIdentifier(name) && bindingFixed(name, runnerChecker);

  return kind === 'package' &&
    fixed &&
    member !== undefined &&
    (runner.expect.has(member) ||
      runner.typeLevel.has(member) ||
      runner.assertObjects.has(member) ||
      member === 'assert')
    ? 'runner'
    : 'unknown';
}

/**
 * The name the end of a chain of fixed `const` aliases stands for: the name imported for an import
 * (`import { expect as runnerExpect }` is `expect`), its own text for a global (declared ambiently, or not at all), and
 * what `boundAs` reads for a destructured or member read. Undefined for any other local, or a chain too long to follow.
 */
function aliasEndName(identifier: ts.Identifier, depth = 0): string | undefined {
  const declaration = runnerChecker?.getSymbolAtLocation(identifier)?.declarations?.[0];

  if (declaration === undefined || ambientDeclaration(declaration)) return identifier.text;

  if (ts.isImportSpecifier(declaration)) return (declaration.propertyName ?? declaration.name).text;

  if (
    ts.isVariableDeclaration(declaration) &&
    declaration.initializer &&
    ts.isIdentifier(declaration.name) &&
    runnerChecker !== undefined &&
    bindingFixed(declaration.name, runnerChecker)
  ) {
    const value = skipValueWrappers(declaration.initializer);

    if (ts.isIdentifier(value)) return depth < ALIAS_DEPTH ? aliasEndName(value, depth + 1) : undefined;
  }

  return boundAs(identifier);
}

/** Whether a name (as `aliasEndName` gives it) is one of the runner's assertion names. */
function assertionNamed(name: string | undefined): boolean {
  return (
    name !== undefined &&
    (runner.expect.has(name) ||
      runner.typeLevel.has(name) ||
      runner.assertObjects.has(name) ||
      name === 'assert')
  );
}

/**
 * What a name an assertion is called through stands for. `runner`: a global (declared ambiently, or not at all), an
 * import of a package (`import { expect } from 'vitest'`), or a local module's re-export of one (`export { expect }
 * from 'vitest'`, `export * from 'vitest'`, `import { expect } from 'vitest'; export { expect }`). `local`: something
 * the file declares itself (a variable, parameter, `catch` binding, destructured name, function or class), which is not
 * the runner's. `unknown`: an import of a local module that is not shown to re-export a package's.
 */
function assertionBinding(identifier: ts.Identifier, depth = 0): 'runner' | 'local' | 'unknown' {
  const declarations = runnerChecker?.getSymbolAtLocation(identifier)?.declarations ?? [];
  let unknown = false;

  const source = identifier.getSourceFile();

  for (const declaration of declarations) {
    if (ambientDeclaration(declaration)) continue;
    const file = declaration.getSourceFile();

    // A script's top-level declaration in another file (a JavaScript file without imports or exports shares the
    // global scope in TypeScript's view): each test file runs in its own realm, so another test file's does not reach
    // this one. One this file imports or requires may: not known.
    if (file !== source) {
      if (loadedBy(source, file)) unknown = true;
      continue;
    }

    if (
      !ts.isImportSpecifier(declaration) &&
      !ts.isImportClause(declaration) &&
      !ts.isNamespaceImport(declaration)
    ) {
      // `const expect = runnerExpect`: what the alias stands for. One that may be written again, or a chain too long to
      // follow, is not known.
      const aliased =
        ts.isVariableDeclaration(declaration) && declaration.initializer
          ? skipValueWrappers(declaration.initializer)
          : undefined;

      if (aliased && ts.isIdentifier(aliased) && ts.isVariableDeclaration(declaration)) {
        const fixed =
          ts.isIdentifier(declaration.name) &&
          runnerChecker !== undefined &&
          bindingFixed(declaration.name, runnerChecker);
        const target = fixed && depth < ALIAS_DEPTH ? assertionBinding(aliased, depth + 1) : 'unknown';

        if (target === 'local') return 'local';

        // A global or an import the runner's only by its own name (`const expect = runnerExpect`): an alias of any
        // other global or package function (`const assert = setTimeout`, `const expect = spy`) is not known to assert.
        // The name it aliases written anywhere (`expect = fake`, `globalThis.expect = fake`): not known either.
        if (
          target === 'unknown' ||
          // Judged where the chain of aliases ends (`const alias = runnerExpect; const expect = alias`).
          !assertionNamed(aliasEndName(aliased)) ||
          nameRebound(aliased) ||
          globalMaybeRebound(aliased)
        )
          unknown = true;
        continue;
      }

      // `const { expect } = runner`, `const expect = runner.expect` with `import * as runner from 'vitest'`: as the
      // same import.
      const member = namespaceMember(declaration);

      if (member !== undefined) {
        if (member === 'unknown') unknown = true;
        continue;
      }

      // `const { expect } = require('@jest/globals')`, `const expect = require('chai').expect`: as the same import.
      const required = requiredBinding(declaration);

      if (required === undefined) return 'local';

      if (required === 'unknown') unknown = true;
      continue;
    }
    const from = ts.findAncestor(declaration, ts.isImportDeclaration);

    if (!from || !ts.isStringLiteral(from.moduleSpecifier)) {
      unknown = true;
      continue;
    }

    if (!/^[./]/.test(from.moduleSpecifier.text)) continue;
    const name = ts.isImportSpecifier(declaration)
      ? (declaration.propertyName ?? declaration.name).text
      : ts.isImportClause(declaration)
        ? 'default'
        : undefined;

    if (name === undefined || !reexportsPackage(moduleFile(from.moduleSpecifier), name, 0)) unknown = true;
  }

  return unknown ? 'unknown' : 'runner';
}

/**
 * Whether a call goes through an assertion name (the runner's `expect`, a type-level check, an assertion object) that
 * is imported from a local module not shown to re-export the runner's (see `assertionBinding`).
 */
function unknownAssertionBinding(call: ts.CallExpression): boolean {
  const root = rootIdentifierNode(call.expression);

  if (root === undefined) return false;
  const named =
    runner.expect.has(root.text) ||
    runner.typeLevel.has(root.text) ||
    (ts.isPropertyAccessExpression(call.expression) &&
      runner.assertObjects.has(call.expression.expression.getText()));

  return named && (assertionBinding(root) === 'unknown' || globalMaybeRebound(root));
}

/**
 * What a `const` bound to a `require` stands for (`const expect = require('chai').expect`, `const { expect } =
 * require('@jest/globals')`): `runner` for a package's, as its import would be; `unknown` for a local module's not shown
 * to re-export a package's; undefined when it is not bound to a `require`.
 */
function requiredBinding(declaration: ts.Declaration): 'runner' | 'unknown' | undefined {
  const declared = ts.getNameOfDeclaration(declaration);
  const bound = declared && ts.isIdentifier(declared) ? declared : undefined;
  let holder: ts.Node = declaration;
  let name: string | undefined;

  // `{ expect }` or `{ expect: e }` in a destructuring: the member taken.
  while (ts.isBindingElement(holder)) {
    if (holder.dotDotDotToken || !ts.isObjectBindingPattern(holder.parent)) return undefined;
    const key = holder.propertyName ?? holder.name;

    if (name === undefined) name = ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : undefined;
    holder = holder.parent.parent;
  }

  if (
    !ts.isVariableDeclaration(holder) ||
    holder.initializer === undefined ||
    !(
      ts.getCombinedNodeFlags(holder) & ts.NodeFlags.Const ||
      // A `var` or `let` that nothing writes again (`var expect = require('chai').expect`).
      (runnerChecker !== undefined && bound !== undefined && bindingFixed(bound, runnerChecker))
    )
  )
    return undefined;
  const loaded = requiredModule(holder.initializer);

  if (loaded === undefined) {
    // `require(name)` with a name that is not written out: the module it loads is not known.
    let call: ts.Expression = skipValueWrappers(holder.initializer);

    while (ts.isPropertyAccessExpression(call) || ts.isElementAccessExpression(call))
      call = skipValueWrappers(call.expression);

    return ts.isCallExpression(call) && requireFunction(call.expression) ? 'unknown' : undefined;
  }

  if (!/^[./]/.test(loaded)) return 'runner';
  // `require('./setup').expect`: the member read.
  const value = skipValueWrappers(holder.initializer);

  if (name === undefined && (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value)))
    name = memberName(value);
  let call: ts.Expression = value;

  while (ts.isPropertyAccessExpression(call) || ts.isElementAccessExpression(call))
    call = skipValueWrappers(call.expression);
  const specifier = ts.isCallExpression(call) ? call.arguments[0] : undefined;

  return name !== undefined && specifier !== undefined && reexportsPackage(moduleFile(specifier), name, 0)
    ? 'runner'
    : 'unknown';
}

/** Whether a file imports or requires another (directly), so that its code runs in the same realm. */
function loadedBy(source: ts.SourceFile, file: ts.SourceFile): boolean {
  return descendants(source).some((node) => {
    const specifier =
      ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
        ? node.moduleSpecifier
        : ts.isCallExpression(node) &&
            node.arguments.length === 1 &&
            ts.isStringLiteralLike(node.arguments[0] as ts.Expression)
          ? node.arguments[0]
          : undefined;

    return specifier !== undefined && moduleFile(specifier) === file;
  });
}

/** The source file a module specifier resolves to, if the program has it. */
function moduleFile(specifier: ts.Expression): ts.SourceFile | undefined {
  const declaration = runnerChecker?.getSymbolAtLocation(specifier)?.valueDeclaration;

  return declaration && ts.isSourceFile(declaration) ? declaration : undefined;
}

/**
 * Whether a module exports `name` as a package's export: re-exported from a package by name or with `export *`, or
 * imported from one and exported, through any depth of local modules. A name it declares itself is not.
 */
function reexportsPackage(source: ts.SourceFile | undefined, name: string, depth: number): boolean {
  if (source === undefined || depth > ALIAS_DEPTH) return false;
  const fromPackage = (specifier: ts.Expression | undefined) =>
    specifier !== undefined && ts.isStringLiteral(specifier) && !/^[./]/.test(specifier.text);
  let star = false;

  for (const statement of source.statements) {
    if (!ts.isExportDeclaration(statement) || statement.isTypeOnly) continue;
    const specifier = statement.moduleSpecifier;
    const clause = statement.exportClause;

    // `export * from 'vitest'` (or from a local module that re-exports it).
    if (clause === undefined) {
      if (fromPackage(specifier) || (specifier && reexportsPackage(moduleFile(specifier), name, depth + 1)))
        star = true;
      continue;
    }

    if (!ts.isNamedExports(clause)) continue;
    const element = clause.elements.find((each) => each.name.text === name && !each.isTypeOnly);

    if (element === undefined) continue;
    const local = (element.propertyName ?? element.name).text;

    // `export { expect } from 'vitest'`, or from a local module.
    if (specifier !== undefined)
      return fromPackage(specifier) || reexportsPackage(moduleFile(specifier), local, depth + 1);

    // `import { expect } from 'vitest'; export { expect }`.
    for (const other of source.statements) {
      if (!ts.isImportDeclaration(other) || !other.importClause || other.importClause.isTypeOnly) continue;
      const bindings = other.importClause.namedBindings;
      const imported =
        bindings && ts.isNamedImports(bindings)
          ? bindings.elements.find((each) => each.name.text === local && !each.isTypeOnly)
          : undefined;

      if (imported === undefined) continue;
      const original = (imported.propertyName ?? imported.name).text;

      return (
        fromPackage(other.moduleSpecifier) ||
        reexportsPackage(moduleFile(other.moduleSpecifier), original, depth + 1)
      );
    }

    return false;
  }

  // Through `export *` only when the module declares no export of that name itself.
  return star && !declaresExport(source, name);
}

/** Whether a module declares an export of that name itself (`export const expect = …`, `export function expect`). */
function declaresExport(source: ts.SourceFile, name: string): boolean {
  return source.statements.some((statement) => {
    const exported =
      ts.canHaveModifiers(statement) &&
      (ts.getModifiers(statement) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);

    if (!exported) return false;

    if (ts.isVariableStatement(statement))
      return statement.declarationList.declarations.some(
        (declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === name,
      );

    return (
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
      statement.name?.text === name
    );
  });
}

/**
 * `assert.equal(a, b)` on one of the runner's assertion objects, `expect.assertions(n)` on anything, or a call of a
 * name the file imports or requires from one of the runner's assertion modules (`assert(x)`, `strictEqual(a, b)`,
 * `assert.strict.equal(a, b)` with `assert` from `node:assert`).
 */
function isAssertCall(node: ts.CallExpression): boolean {
  if (ts.isPropertyAccessExpression(node.expression)) {
    const holder = rootIdentifierNode(node.expression.expression);

    // Not through a local of the name (`const assert = fake`), nor one written anywhere.
    if (
      runner.assertObjects.has(node.expression.expression.getText()) &&
      !(
        holder &&
        (assertionBinding(holder) !== 'runner' || nameRebound(holder) || globalMaybeRebound(holder))
      )
    )
      return true;

    if (runner.assertionCounts.has(node.expression.name.text)) return true;
  }
  // A call that runs a node:assert function, never one that only reads or binds it (`assert.equal.bind(...)`).
  return nodeAssertName(node) !== undefined;
}

/** A name bound to a value of an assertion module: the declaration that binds it and the export it stands for. */
interface AssertBinding {
  declaration: ts.Node;
  /** The export (`throws`), `default` for a default import, `*` for the whole module. */
  exported: string;
}

const assertBindings = new WeakMap<
  ts.SourceFile,
  { modules: Set<string>; names: Map<string, AssertBinding> }
>();

/**
 * The assertion module binding an identifier refers to, resolved by symbol when the type checker is at hand: a local
 * of the same name that shadows the import (`const eq = (a, b) => a === b`) is not the assertion.
 */
function assertModuleBinding(identifier: ts.Identifier): AssertBinding | undefined {
  const binding = assertModuleBindings(identifier.getSourceFile()).get(identifier.text);

  if (runnerChecker === undefined || runner.assertModules.size === 0) return binding;
  const symbol = runnerChecker.getSymbolAtLocation(identifier);

  if (binding !== undefined && symbol?.declarations?.includes(binding.declaration as ts.Declaration))
    return binding;

  // Bound inside a function (`const assert = require('node:assert')` in a test): the `const` declaring the name.
  // In a JavaScript file a `require` binds an alias, which has declarations but no value declaration.
  const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];

  if (
    declaration === undefined ||
    (!ts.isVariableDeclaration(declaration) && !ts.isBindingElement(declaration))
  )
    return undefined;
  let holder: ts.Node = declaration;

  while (ts.isBindingElement(holder)) holder = holder.parent.parent;

  if (
    !ts.isVariableDeclaration(holder) ||
    ts.isSourceFile(holder.parent.parent.parent) ||
    (ts.getCombinedNodeFlags(holder) & ts.NodeFlags.Const) === 0 ||
    !holder.initializer ||
    !runner.assertModules.has(requiredModule(holder.initializer) ?? '')
  )
    return undefined;
  const local = new Map<string, AssertBinding>();
  bindAssertNames(local, holder.name, holder, requiredExport(holder.initializer));

  return local.get(identifier.text);
}

/** The module a `require('…')` call loads, through member accesses on its result (`require('node:assert').strict`). */
/** What an assertion module binding stands for when it is the module itself: the module, its default, `strict`. */
const MODULE_ITSELF = new Set(['*', 'default', 'strict']);
/** The export of a binding that cannot be read; its calls keep all their arguments as compared values. */
const UNKNOWN_EXPORT = '?';

/** A member read through brackets by a key that is not a literal (`assert[name]`). */
const COMPUTED_MEMBER = '[computed]';

/**
 * The members an expression reads, outermost last, from the name or call it starts with: `assert.strict.equal` and
 * `assert['strict']['equal']` are `strict, equal`; a key that is not a literal is `COMPUTED_MEMBER`.
 */
function readMembers(expression: ts.Expression): string[] {
  const path: string[] = [];

  for (
    let current = skipParens(expression);
    ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current);
    current = skipParens(current.expression)
  )
    path.unshift(memberName(current) ?? COMPUTED_MEMBER);

  return path;
}

/** A member path read on an assertion module with the leading `strict`s (the module in strict mode) left out. */
function moduleMembers(path: string[]): string[] {
  let start = 0;

  // `strict` is the module in strict mode, `default` the module itself (a namespace import's default).
  while (path[start] === 'strict' || path[start] === 'default') start++;

  return path.slice(start);
}

/**
 * The export of an assertion module a `require` expression stands for: `*` for the module
 * (`require('node:assert')`, also through `.strict`, which is the module in strict mode), the member read on it
 * (`require('node:assert').strictEqual`, `require('node:assert').strict.equal`), or unknown for anything deeper.
 */
function requiredExport(expression: ts.Expression): string {
  const rest = moduleMembers(readMembers(expression));

  if (rest.includes(COMPUTED_MEMBER)) return UNKNOWN_EXPORT;

  return rest.length === 0 ? '*' : rest.length === 1 ? (rest[0] as string) : UNKNOWN_EXPORT;
}

/**
 * Whether an identifier is a `require` function: `require` that is CommonJS's own (no declaration of the file's code
 * binds it, such as `function require() {}`, `const require = createFake()` or a parameter; only an ambient one, from
 * Node's types, or none at all), or a name bound to `createRequire(…)` (`const load = createRequire(import.meta.url)`).
 */
function isCommonJsRequire(identifier: ts.Identifier): boolean {
  const symbol = runnerChecker?.getSymbolAtLocation(identifier);
  const declarations = symbol?.declarations ?? [];

  // `require = fake` (or a `let` holding `createRequire(…)` written again) may load anything.
  if (nameRebound(identifier)) return false;

  // `const load = createRequire(import.meta.url)`, under any name, at the top level or in a function.
  if (identifier.text !== 'require')
    return declarations.length > 0 && declarations.every((declaration) => createdRequire(declaration));

  return declarations.every((declaration) => ambientDeclaration(declaration) || createdRequire(declaration));
}

/** `const require = createRequire(import.meta.url)` (`node:module`), the `require` of an ES module. */
function createdRequire(declaration: ts.Declaration): boolean {
  if (
    !ts.isVariableDeclaration(declaration) ||
    (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) === 0 ||
    !declaration.initializer
  )
    return false;
  const value = skipParens(declaration.initializer);

  return ts.isCallExpression(value) && nodeCreateRequire(value.expression);
}

/** Whether a callee is a `require` function: a name `isCommonJsRequire` accepts, or `createRequire(…)` called inline. */
function requireFunction(callee: ts.Expression): boolean {
  const value = skipParens(callee);

  if (ts.isIdentifier(value)) return isCommonJsRequire(value);

  return ts.isCallExpression(value) && nodeCreateRequire(value.expression);
}

/** The modules `createRequire` comes from. */
const MODULE_MODULES = new Set(['node:module', 'module']);
/** Expressions `nodeCreateRequire` is deciding, so that names defined in terms of each other end. */
const decidingCreateRequire = new Set<ts.Node>();

/**
 * Whether an expression is Node's own `createRequire`, with no local shadow: a name imported from `node:module` or
 * `module` (`import { createRequire as make } from 'node:module'`), a member of that module's namespace or default
 * import (`mod.createRequire`), or of the module required (`require('node:module').createRequire`, also through a
 * `const` holding it or destructured from it). A `createRequire` from anywhere else may load nothing real.
 */
function nodeCreateRequire(expression: ts.Expression): boolean {
  const value = skipParens(expression);

  if (decidingCreateRequire.has(value)) {
    provisionalAnswers++;

    return false;
  }
  decidingCreateRequire.add(value);

  try {
    if (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value)) {
      if (memberName(value) !== 'createRequire') return false;
      const holder = skipParens(value.expression);

      if (MODULE_MODULES.has(requiredModule(holder) ?? '')) return true;

      return ts.isIdentifier(holder) && boundToModule(holder, true);
    }

    return ts.isIdentifier(value) && boundToModule(value, false);
  } finally {
    decidingCreateRequire.delete(value);
  }
}

/**
 * Whether a name is bound to `node:module` itself (`whole`: a namespace or default import, `const mod =
 * require('node:module')`) or to its `createRequire` (an import specifier, `const { createRequire } =
 * require('node:module')`, `const make = require('node:module').createRequire`).
 */
function boundToModule(identifier: ts.Identifier, whole: boolean): boolean {
  const declarations = runnerChecker?.getSymbolAtLocation(identifier)?.declarations ?? [];

  return (
    declarations.length > 0 &&
    declarations.every((declaration) => {
      let node: ts.Node = declaration;

      if (ts.isImportSpecifier(node) || ts.isImportClause(node) || ts.isNamespaceImport(node)) {
        const named = ts.isImportSpecifier(node);
        const exported = ts.isImportSpecifier(node) ? (node.propertyName ?? node.name).text : undefined;

        while (!ts.isImportDeclaration(node) && node.parent) node = node.parent;

        return (
          ts.isImportDeclaration(node) &&
          !node.importClause?.isTypeOnly &&
          ts.isStringLiteral(node.moduleSpecifier) &&
          MODULE_MODULES.has(node.moduleSpecifier.text) &&
          (whole ? !named : exported === 'createRequire')
        );
      }

      if (ts.isBindingElement(node)) {
        const key = node.propertyName ?? node.name;
        const holder = node.parent.parent;

        return (
          !whole &&
          ts.isIdentifier(key) &&
          key.text === 'createRequire' &&
          ts.isObjectBindingPattern(node.parent) &&
          ts.isVariableDeclaration(holder) &&
          (ts.getCombinedNodeFlags(holder) & ts.NodeFlags.Const) !== 0 &&
          holder.initializer !== undefined &&
          MODULE_MODULES.has(requiredModule(holder.initializer) ?? '') &&
          readMembers(holder.initializer).length === 0
        );
      }

      if (
        !ts.isVariableDeclaration(node) ||
        (ts.getCombinedNodeFlags(node) & ts.NodeFlags.Const) === 0 ||
        !node.initializer
      )
        return false;
      const initializer = skipParens(node.initializer);

      return whole
        ? MODULE_MODULES.has(requiredModule(initializer) ?? '') && readMembers(initializer).length === 0
        : nodeCreateRequire(initializer);
    })
  );
}

function requiredModule(expression: ts.Expression): string | undefined {
  let current = skipParens(expression);

  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current))
    current = skipParens(current.expression);

  return ts.isCallExpression(current) &&
    requireFunction(current.expression) &&
    current.arguments.length === 1 &&
    ts.isStringLiteralLike(current.arguments[0] as ts.Expression)
    ? (current.arguments[0] as ts.StringLiteralLike).text
    : undefined;
}

/**
 * The names a file binds at its top level to values of the runner's assertion modules (`import assert from
 * 'node:assert/strict'`, `import { equal } from 'node:assert'`, `const assert = require('node:assert')`), each a
 * function or an object of functions that assert when called. Type-only imports bind nothing.
 */
function assertModuleBindings(source: ts.SourceFile): Map<string, AssertBinding> {
  const cached = assertBindings.get(source);

  if (cached && cached.modules === runner.assertModules) return cached.names;
  const names = new Map<string, AssertBinding>();
  const bind = (name: ts.BindingName, declaration: ts.Node, exported: string): void =>
    bindAssertNames(names, name, declaration, exported);

  if (runner.assertModules.size > 0)
    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement)) {
        const clause = statement.importClause;

        if (
          !clause ||
          clause.isTypeOnly ||
          !ts.isStringLiteral(statement.moduleSpecifier) ||
          !runner.assertModules.has(statement.moduleSpecifier.text)
        )
          continue;

        if (clause.name) names.set(clause.name.text, { declaration: clause, exported: 'default' });
        const bindings = clause.namedBindings;

        if (bindings && ts.isNamespaceImport(bindings))
          names.set(bindings.name.text, { declaration: bindings, exported: '*' });
        else if (bindings)
          for (const element of bindings.elements)
            if (!element.isTypeOnly)
              names.set(element.name.text, {
                declaration: element,
                exported: (element.propertyName ?? element.name).text,
              });
      } else if (
        ts.isImportEqualsDeclaration(statement) &&
        !statement.isTypeOnly &&
        ts.isExternalModuleReference(statement.moduleReference) &&
        ts.isStringLiteralLike(statement.moduleReference.expression) &&
        runner.assertModules.has(statement.moduleReference.expression.text)
      )
        names.set(statement.name.text, { declaration: statement, exported: '*' });
      else if (ts.isVariableStatement(statement))
        for (const declaration of statement.declarationList.declarations) {
          const loaded = declaration.initializer ? requiredModule(declaration.initializer) : undefined;

          if (loaded !== undefined && runner.assertModules.has(loaded))
            bind(declaration.name, declaration, requiredExport(declaration.initializer as ts.Expression));
        }
    }
  assertBindings.set(source, { modules: runner.assertModules, names });

  return names;
}

/**
 * Record the names a binding of an assertion module's value binds (`exported`: what the whole value is), into
 * `names`: a plain name the value, a destructured one the member its key names.
 */
function bindAssertNames(
  names: Map<string, AssertBinding>,
  name: ts.BindingName,
  declaration: ts.Node,
  exported: string,
): void {
  if (ts.isIdentifier(name)) {
    // A `let` or `var` written anywhere (`assert = fake`) may hold anything.
    if (
      !(ts.getCombinedNodeFlags(name.parent) & ts.NodeFlags.Const) &&
      !(runnerChecker && bindingFixed(name, runnerChecker))
    )
      return;
    names.set(name.text, { declaration, exported });

    return;
  }

  for (const element of name.elements) {
    if (ts.isOmittedExpression(element)) continue;
    const key = element.propertyName ?? element.name;
    // `const { throws: mustThrow } = require('node:assert')` binds `throws`, also below `strict` (the module
    // itself); a member of anything else, a computed key or an array pattern is unknown.
    const member =
      ts.isObjectBindingPattern(name) && !element.dotDotDotToken && MODULE_ITSELF.has(exported)
        ? ts.isIdentifier(key) || ts.isStringLiteralLike(key)
          ? key.text
          : UNKNOWN_EXPORT
        : UNKNOWN_EXPORT;
    bindAssertNames(names, element.name, element, member);
  }
}

/** The identifier an expression starts from (`assert` in `assert.strict.equal`), if any. */
function rootIdentifierNode(expression: ts.Expression): ts.Identifier | undefined {
  let current = expression;

  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current))
    current = current.expression;

  return ts.isIdentifier(current) ? current : undefined;
}

function rootIdentifier(expression: ts.Expression): string | undefined {
  let current = expression;

  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current))
    current = current.expression;

  return ts.isIdentifier(current) ? current.text : undefined;
}

function propertyChain(expression: ts.Expression): string[] {
  const chain: string[] = [];
  let current = expression;

  while (ts.isPropertyAccessExpression(current)) {
    chain.push(current.name.text);
    current = current.expression;
  }

  return chain;
}

function descendants(node: ts.Node): ts.Node[] {
  // A whole file is walked by many scans: once is enough (callers never change the list).
  const cached = ts.isSourceFile(node) ? fileNodes.get(node) : undefined;

  if (cached) return cached;
  const result: ts.Node[] = [];
  const visit = (current: ts.Node) => {
    result.push(current);
    ts.forEachChild(current, visit);
  };
  ts.forEachChild(node, visit);

  if (ts.isSourceFile(node)) fileNodes.set(node, result);

  return result;
}

const fileNodes = new WeakMap<ts.SourceFile, ts.Node[]>();
const fileNames = new WeakMap<ts.SourceFile, Map<string, ts.Identifier[]>>();

/** The identifiers of a file with a given text, indexed once per file. */
function identifiersNamed(source: ts.SourceFile, text: string): readonly ts.Identifier[] {
  let index = fileNames.get(source);

  if (index === undefined) {
    index = new Map();

    for (const node of descendants(source))
      if (ts.isIdentifier(node)) {
        const list = index.get(node.text);

        if (list) list.push(node);
        else index.set(node.text, [node]);
      }
    fileNames.set(source, index);
  }

  return index.get(text) ?? [];
}

function contains(parent: ts.Node, child: ts.Node): boolean {
  return child.getStart() >= parent.getStart() && child.getEnd() <= parent.getEnd();
}

function location(
  source: ts.SourceFile,
  node: ts.Node,
  file: string,
): { file: string; range: { start: number; end: number } } {
  return {
    file,
    range: {
      start: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      end: source.getLineAndCharacterOfPosition(node.getEnd()).line + 1,
    },
  };
}

/**
 * Source text of a literal argument, or null. Numeric literals are normalised to decimal
 * (`0x10` -> `'16'`), a leading `-`/`+` on a numeric or bigint literal is folded in (`-1` -> `'-1'`),
 * and parentheses are ignored.
 */
/**
 * The literal text of a call argument, or null. Arrays and object literals of number/boolean literals are
 * recorded as JSON with numbers as decimal strings (`["1","2"]`, `{"total":"1000","vip":true}`), so they stay exact.
 */
function literalArgument(input: ts.Expression): string | null {
  const node = skipParens(input);
  const scalar = (e: ts.Expression): string | boolean | null => {
    const text = literalArgument(e);

    if (text === 'true' || text === 'false') return text === 'true';

    return text !== null && /^-?\d+(?:\.\d+)?$/.test(text) ? text : null;
  };

  if (ts.isArrayLiteralExpression(node)) {
    const values = node.elements.map((e) => (ts.isSpreadElement(e) ? null : scalar(e)));

    return values.every((v) => v !== null) ? JSON.stringify(values) : null;
  }

  if (ts.isObjectLiteralExpression(node)) {
    const out: Record<string, string | boolean> = {};

    for (const prop of node.properties) {
      if (!ts.isPropertyAssignment(prop)) return null;
      const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
      const value = scalar(prop.initializer);

      if (key === null || value === null) return null;
      out[key] = value;
    }

    return JSON.stringify(out);
  }
  // `text` is the value as a double; plain decimal digits are kept as written so large integers stay exact.
  const digits = (n: ts.NumericLiteral) => (/^\d+$/.test(n.getText()) ? n.getText() : n.text);

  if (ts.isNumericLiteral(node)) return digits(node);

  if (ts.isBigIntLiteral(node)) return node.text;

  if (
    ts.isPrefixUnaryExpression(node) &&
    (node.operator === ts.SyntaxKind.MinusToken || node.operator === ts.SyntaxKind.PlusToken)
  ) {
    const operand = skipParens(node.operand);

    if (!ts.isNumericLiteral(operand) && !ts.isBigIntLiteral(operand)) return null;
    const text = ts.isNumericLiteral(operand) ? digits(operand) : operand.text;

    return node.operator === ts.SyntaxKind.MinusToken ? `-${text}` : text;
  }

  return ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword
    ? node.getText()
    : null;
}

function literalString(node: ts.Node | undefined): string | undefined {
  return node && ts.isStringLiteralLike(node) ? node.text : undefined;
}

function isFunction(node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

function isSourceFile(file: string): boolean {
  return /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/.test(file);
}

function collectFiles(root: string, includes: string[], excludes: string[]): string[] {
  const result: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue;
      const file = path.join(dir, entry.name);

      if (entry.isDirectory()) walk(file);
      // Links are not followed: one could point outside the project root.
      else if (entry.isFile() && isSourceFile(file)) {
        const relative = toPosixRelative(root, file);

        if (
          includes.some((pattern) =>
            expandBraces(pattern).some((expanded) => globMatches(relative, expanded)),
          ) &&
          !excludes.some((pattern) =>
            expandBraces(pattern).some((expanded) => globMatches(relative, expanded)),
          )
        )
          result.push(file);
      }
    }
  };
  walk(root);

  return result.sort();
}

function globMatches(file: string, pattern: string): boolean {
  const normalized = pattern.split('\\').join('/');
  let regex = '^';

  for (let index = 0; index < normalized.length; ) {
    if (normalized.startsWith('**/', index)) {
      regex += '(?:.*/)?';
      index += 3;
      continue;
    }

    if (normalized.startsWith('**', index)) {
      regex += '.*';
      index += 2;
      continue;
    }
    const character = normalized[index];

    if (character === undefined) break;

    if (character === '*') regex += '[^/]*';
    else if (character === '?') regex += '.';
    else regex += /[.+^${}()|[\]\\]/.test(character) ? `\\${character}` : character;
    index += 1;
  }

  return new RegExp(`${regex}$`).test(file);
}

function expandBraces(pattern: string): string[] {
  const start = pattern.indexOf('{');

  if (start < 0) return [pattern];
  const end = pattern.indexOf('}', start);

  if (end < 0) return [pattern];

  return pattern
    .slice(start + 1, end)
    .split(',')
    .flatMap((part) => expandBraces(`${pattern.slice(0, start)}${part}${pattern.slice(end + 1)}`));
}
// Bundler resolution, like Vitest's: extensionless relative imports resolve, and so do `.js` specifiers for `.ts` files.
const DEFAULT_COMPILER_OPTIONS: ts.CompilerOptions = {
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  target: ts.ScriptTarget.ES2024,
  allowJs: true,
};

/**
 * Compiler options from the project's tsconfig. Only files inside the root are read: a configured tsconfig
 * outside it (or behind a link leaving it), an `extends` base outside it and parent directories are ignored.
 */
function readCompilerOptions(root: string, config: VeritasConfig): ts.CompilerOptions {
  const inside = (name: string) => {
    try {
      resolveInsideRoot(root, name);

      return true;
    } catch {
      return false;
    }
  };
  const configFile = path.resolve(root, config.project.tsconfig ?? 'tsconfig.json');

  if (!inside(configFile) || !ts.sys.fileExists(configFile)) return DEFAULT_COMPILER_OPTIONS;
  const parsed = ts.readConfigFile(configFile, ts.sys.readFile);

  if (parsed.error) return DEFAULT_COMPILER_OPTIONS;
  const host: ts.ParseConfigHost = {
    useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
    readDirectory: (dir, ...rest) => (inside(dir) ? ts.sys.readDirectory(dir, ...rest) : []),
    fileExists: (name) => inside(name) && ts.sys.fileExists(name),
    readFile: (name) => (inside(name) ? ts.sys.readFile(name) : undefined),
  };

  return ts.parseJsonConfigFileContent(parsed.config, host, path.dirname(configFile)).options;
}
