import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

test('kernel and approval policy do not import infrastructure', () => {
  const kernel = new URL('../src/agent/kernel/', import.meta.url);
  const files = [
    ...readdirSync(kernel).filter(name => name.endsWith('.ts')).map(name => new URL(name, kernel)),
    new URL('../src/authorization/policy/evaluate.ts', import.meta.url),
    new URL('../src/authorization/human-approval.ts', import.meta.url),
  ];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /(?:from\s*|import\s*\(?\s*)['"](?:node:(?:fs|sqlite|http|https|child_process)|[^'"]*\/(?:storage|bootstrap|api|providers|event\/sources|worker\/agents)\/)/,
      file.pathname);
  }
});

test('inbox dispatch stays independent of domain payload definitions', () => {
  const source = readFileSync(new URL('../src/agent/kernel/input-inbox.ts', import.meta.url), 'utf8');
  const imports = [...source.matchAll(/\bfrom ['"]([^'"]+)['"]/g)].map(([, path]) => path);
  assert.deepEqual(imports.sort(), ['../../event/message.js', 'node:util', 'zod']);
  const message = readFileSync(new URL('../src/event/message.ts', import.meta.url), 'utf8');
  const messageImports = [...message.matchAll(/\bfrom ['"]([^'"]+)['"]/g)].map(([, path]) => path);
  assert.deepEqual(messageImports.sort(), ['../shared/model.js', 'node:crypto', 'zod']);
});

test('inbound adapters and delivery orchestration leave Task and Run transitions to the kernel', () => {
  const src = new URL('../src/', import.meta.url);
  for (const directory of ['api', 'interaction', 'event', 'authorization', 'bootstrap']) {
    const root = new URL(`${directory}/`, src);
    for (const name of readdirSync(root, { recursive: true }).filter(name => name.endsWith('.ts'))) {
      const file = new URL(name, root);
      assert.doesNotMatch(readFileSync(file, 'utf8'),
        /\.(?:saveTask|saveTransition|saveRun|replaceRun|setTaskOwner|saveReopenedTask|deleteInactiveTask)\s*\(/, file.pathname);
    }
  }
});

test('kernel business handlers submit Task and Run changes through the lifecycle workflow', () => {
  const kernel = new URL('../src/agent/kernel/', import.meta.url);
  for (const name of readdirSync(kernel).filter(name => name.endsWith('.ts') && name !== 'task-lifecycle.ts')) {
    assert.doesNotMatch(readFileSync(new URL(name, kernel), 'utf8'),
      /\.(?:saveTransition|saveRun|replaceRun|saveReopenedTask|deleteInactiveTask)\s*\(/, name);
  }
});

// Check source dependencies, including type queries and dynamic imports, using the project's resolver.
import ts from 'typescript';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

type Dependency = { target: string; typeOnly: boolean };
function sourceDependencies() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const config = ts.readConfigFile(resolve(root, 'tsconfig.json'), ts.sys.readFile);
  assert.equal(config.error, undefined);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  const program = ts.createProgram(parsed.fileNames, parsed.options);
  const graph = new Map<string, Dependency[]>();
  for (const source of program.getSourceFiles().filter(file => file.fileName.startsWith(`${root}/src/`))) {
    const edges: Dependency[] = [];
    const visit = (node: ts.Node) => {
      let specifier: string | undefined;
      let typeOnly = false;
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        specifier = node.moduleSpecifier.text;
        if (ts.isImportDeclaration(node)) {
          const clause = node.importClause;
          typeOnly = Boolean(clause?.isTypeOnly || (!clause?.name && clause?.namedBindings &&
            ts.isNamedImports(clause.namedBindings) && clause.namedBindings.elements.length > 0 &&
            clause.namedBindings.elements.every(item => item.isTypeOnly)));
        } else typeOnly = node.isTypeOnly || Boolean(node.exportClause && ts.isNamedExports(node.exportClause) &&
          node.exportClause.elements.length > 0 && node.exportClause.elements.every(item => item.isTypeOnly));
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
        specifier = node.argument.literal.text;
        typeOnly = true;
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword &&
          node.arguments[0] && ts.isStringLiteral(node.arguments[0])) specifier = node.arguments[0].text;
      if (specifier?.startsWith('.')) {
        const target = ts.resolveModuleName(specifier, source.fileName, parsed.options, ts.sys).resolvedModule?.resolvedFileName;
        assert.ok(target, `Unresolved ${source.fileName}: ${specifier}`);
        if (target.startsWith(`${root}/src/`)) edges.push({ target: relative(`${root}/src`, target), typeOnly });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    graph.set(relative(`${root}/src`, source.fileName), edges);
  }
  return graph;
}

function crossModuleCycles(graph: Map<string, Dependency[]>, includeTypes: boolean): string[][] {
  // Strongly connected components allow cycles within one responsibility directory.
  let index = 0;
  const indices = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const active = new Set<string>();
  const cycles: string[][] = [];
  function visit(file: string) {
    indices.set(file, index);
    low.set(file, index++);
    stack.push(file);
    active.add(file);
    for (const edge of graph.get(file) ?? []) {
      if (!includeTypes && edge.typeOnly) continue;
      if (!indices.has(edge.target)) {
        visit(edge.target);
        low.set(file, Math.min(low.get(file)!, low.get(edge.target)!));
      } else if (active.has(edge.target)) low.set(file, Math.min(low.get(file)!, indices.get(edge.target)!));
    }
    if (low.get(file) !== indices.get(file)) return;
    const component: string[] = [];
    let next: string;
    do { next = stack.pop()!; active.delete(next); component.push(next); } while (next !== file);
    if (new Set(component.map(dirname)).size > 1) cycles.push(component);
  }
  for (const file of graph.keys()) if (!indices.has(file)) visit(file);
  return cycles;
}

test('cross-module source dependencies are acyclic for runtime and types', () => {
  const graph = sourceDependencies();
  assert.deepEqual(crossModuleCycles(graph, false), [], 'Runtime dependency cycle');
  assert.deepEqual(crossModuleCycles(graph, true), [], 'Type dependency cycle across modules');
  for (const [file, edges] of graph) for (const { target } of edges) {
    if (!file.startsWith('bootstrap/')) assert.ok(!target.startsWith('bootstrap/'), `${file} imports startup ${target}`);
    if (/^(agent\/(kernel|router|task|worker)|authorization)\//.test(file))
      assert.ok(!target.startsWith('storage/'), `${file} imports concrete storage ${target}`);
    if (file === 'event/model.ts')
      assert.ok(!/^(agent|interaction|authorization)\//.test(target), `Source fact imports processing state ${target}`);
    if (file === 'event/message.ts')
      assert.ok(target.startsWith('shared/'), `Message envelope imports business code ${target}`);
    if (file.startsWith('agent/task/'))
      assert.ok(!target.startsWith('agent/kernel/'), `Task rule imports kernel ${target}`);
    if (/agent\/worker\/verifiers\//.test(file))
      assert.notEqual(target, 'agent/worker/group-verifiers.ts', `Verifier imports its factory: ${file}`);
  }
});

test('dependency checker distinguishes types and permits only internal cycles', () => {
  const graph = new Map<string, Dependency[]>([
    ['one/a.ts', [{ target: 'two/b.ts', typeOnly: true }]],
    ['two/b.ts', [{ target: 'one/a.ts', typeOnly: false }]],
  ]);
  assert.deepEqual(crossModuleCycles(graph, false), []);
  assert.equal(crossModuleCycles(graph, true).length, 1);
  assert.deepEqual(crossModuleCycles(new Map([
    ['one/a.ts', [{ target: 'one/b.ts', typeOnly: false }]],
    ['one/b.ts', [{ target: 'one/a.ts', typeOnly: true }]],
  ]), true), []);
});
