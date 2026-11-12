/**
 * Finds the server actions in `src` the way Next does: by the `'use server'` directive, not by
 * the file name. A module whose first statement is the directive exports actions; a function whose
 * body starts with it is an inline action. Both are found by the TypeScript parser, so comments and
 * strings that merely mention the directive don't count.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export const SRC_DIR = fileURLToPath(new URL('../../src/', import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(name) && !name.endsWith('.d.ts') ? [path] : [];
  });
}

export function parse(path: string): ts.SourceFile {
  const kind = path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, kind);
}

/** Whether a list of statements opens with the `'use server'` directive (a directive prologue). */
function startsWithUseServer(statements: readonly ts.Statement[]): boolean {
  for (const s of statements) {
    if (!ts.isExpressionStatement(s) || !ts.isStringLiteral(s.expression)) return false;
    if (s.expression.text === 'use server') return true;
  }
  return false;
}

export interface ActionModule {
  /** The path under src, with forward slashes (`app/admin/actions.ts`). */
  rel: string;
  path: string;
  file: ts.SourceFile;
}

/** Every module in src that starts with `'use server'`. */
export function serverActionModules(): ActionModule[] {
  return sourceFiles(SRC_DIR)
    .map((path) => ({ path, rel: relative(SRC_DIR, path).replaceAll('\\', '/'), file: parse(path) }))
    .filter((m) => startsWithUseServer(m.file.statements));
}

/** Functions anywhere in src whose own body starts with `'use server'`: inline actions. */
export function inlineServerActions(): string[] {
  const found: string[] = [];
  for (const path of sourceFiles(SRC_DIR)) {
    const file = parse(path);
    const visit = (n: ts.Node) => {
      if (ts.isFunctionLike(n) && 'body' in n && n.body && ts.isBlock(n.body) && startsWithUseServer(n.body.statements)) {
        found.push(`${relative(SRC_DIR, path).replaceAll('\\', '/')}:${file.getLineAndCharacterOfPosition(n.getStart()).line + 1}`);
      }
      ts.forEachChild(n, visit);
    };
    visit(file);
  }
  return found;
}

const isExported = (s: ts.Statement) =>
  ts.canHaveModifiers(s) && (ts.getModifiers(s) ?? []).some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword);

/**
 * The exported actions of a `'use server'` module. Types may be exported too; anything else must
 * be a plain `export async function` declaration, so a scan can read its body (an arrow function
 * or a re-export would hide it). Returns the problems found as `problems`.
 */
export function exportedActions(m: ActionModule): { actions: ts.FunctionDeclaration[]; problems: string[] } {
  const actions: ts.FunctionDeclaration[] = [];
  const problems: string[] = [];
  for (const s of m.file.statements) {
    if (ts.isExportDeclaration(s)) {
      if (!s.isTypeOnly) problems.push(`${m.rel}: re-export ${s.getText()}`);
      continue;
    }
    if (ts.isExportAssignment(s)) {
      problems.push(`${m.rel}: export default`);
      continue;
    }
    if (!isExported(s)) continue;
    if (ts.isTypeAliasDeclaration(s) || ts.isInterfaceDeclaration(s)) continue;
    if (!ts.isFunctionDeclaration(s) || !s.body) {
      problems.push(`${m.rel}: ${s.getText().slice(0, 60)} is not a function declaration`);
      continue;
    }
    if ((ts.getModifiers(s) ?? []).some((mod) => mod.kind === ts.SyntaxKind.DefaultKeyword)) {
      problems.push(`${m.rel}: ${s.name?.text ?? 'default'} is a default export`);
      continue;
    }
    if (!(ts.getModifiers(s) ?? []).some((mod) => mod.kind === ts.SyntaxKind.AsyncKeyword)) {
      problems.push(`${m.rel}: ${s.name?.text} is not async`);
      continue;
    }
    actions.push(s);
  }
  return { actions, problems };
}

/** `await f(...)` or `f(...)` → the call, else null. */
function callOf(e: ts.Expression | undefined): ts.CallExpression | null {
  if (!e) return null;
  const inner = ts.isAwaitExpression(e) ? e.expression : e;
  return ts.isCallExpression(inner) ? inner : null;
}

/**
 * Arguments that run nothing before the guard does: none for `requireAdmin()`; for `runAction`, a
 * function (only defined here, run by the guard after its check) and an options object of string
 * literals.
 */
function inertArgument(a: ts.Expression): boolean {
  if (ts.isArrowFunction(a) || ts.isFunctionExpression(a)) return true;
  if (ts.isObjectLiteralExpression(a)) {
    return a.properties.every(
      (p) => ts.isPropertyAssignment(p) && (ts.isStringLiteral(p.initializer) || ts.isNoSubstitutionTemplateLiteral(p.initializer)),
    );
  }
  return false;
}

/**
 * Whether the function's FIRST statement is a call to one of `guards` (awaited, assigned or
 * returned), with arguments that run nothing first. Nothing may come before it: not a form read,
 * not a lookup, not a write. With `awaited`, the call must be awaited right there (a guard that
 * redirects by throwing stops nothing unless its promise is awaited).
 */
export function guardIsFirst(fn: ts.FunctionDeclaration, guards: readonly string[], opts: { awaited?: boolean } = {}): boolean {
  const first = fn.body?.statements[0];
  if (!first) return false;
  let expr: ts.Expression | undefined;
  if (ts.isExpressionStatement(first) || ts.isReturnStatement(first)) expr = first.expression;
  else if (ts.isVariableStatement(first) && first.declarationList.declarations.length === 1) {
    expr = first.declarationList.declarations[0]!.initializer;
  }
  if (opts.awaited && !(expr && ts.isAwaitExpression(expr))) return false;
  const call = callOf(expr);
  if (!call || !ts.isIdentifier(call.expression) || !guards.includes(call.expression.text)) return false;
  return call.arguments.every(inertArgument);
}
