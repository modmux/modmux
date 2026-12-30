// deno-test-to-vitest.ts — moves tests from `deno test` to Vitest.
//
//   node scripts/deno-test-to-vitest.ts tests/contract/streaming-performance_test.ts [more files]
//   pnpm fmt
//
// Rewrites Deno.test and the Deno APIs tests use, renames each file to
// *.test.ts, and lists what needs converting by hand. Assertions stay on
// @std/assert, so they check exactly what they did before.

import { existsSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseAst } from "vitest/node";

// deno-lint-ignore no-explicit-any
type AstNode = { type: string; start: number; end: number; [key: string]: any };

interface Edit {
  start: number;
  end: number;
  text: string;
}

export interface Conversion {
  code: string;
  /** What to convert or check by hand, with line numbers in `code`. */
  followUps: string[];
}

const HOOKS = ["beforeAll", "beforeEach", "afterEach", "afterAll"];
const SANITIZERS = ["sanitizeOps", "sanitizeResources", "sanitizeExit"];
const TEST_OPTIONS = ["name", "ignore", "fn", ...SANITIZERS];
const UNDONE_AFTER_A_TEST = ["vi.stubEnv", "makeTempDir"];
const FILE_FUNCTIONS: Record<string, string> = {
  "Deno.writeTextFile": "fs.writeFile",
  "Deno.readTextFile": "fs.readFile",
  "Deno.mkdir": "fs.mkdir",
  "Deno.remove": "fs.rm",
  "Deno.stat": "fs.stat",
};

/**
 * Converts the source of one test file. `supportPath` is the import path of
 * tests/support from that file.
 */
export function convertDenoTests(
  source: string,
  supportPath: string,
): Conversion {
  // Tests are converted second, so that their options are already rewritten.
  const converted = convertTests(convertApis(source));
  const imports = importsFor(converted, supportPath);
  const code = insertImports(converted, imports);
  return { code, followUps: findFollowUps(code, imports) };
}

/** Where a converted test file goes: tests/a_b_test.ts → tests/a-b.test.ts. */
export function vitestFileName(path: string): string {
  const name = basename(path, "_test.ts").replaceAll("_", "-");
  return join(dirname(path), `${name}.test.ts`);
}

function convertApis(source: string): string {
  const program = parse(source);
  const startsServer = source.includes("Deno.serve(");
  const readsFileInfo = source.includes("Deno.stat(");
  const serverFunctions = new Set<string>();
  const edits: Edit[] = [];
  const replace = (node: AstNode, text: string) =>
    edits.push({ start: node.start, end: node.end, text });
  const insert = (at: number, text: string) =>
    edits.push({ start: at, end: at, text });

  walk(program, (node, ancestors) => {
    const parent = ancestors.at(-1);
    if (node.type === "MemberExpression") {
      const name = memberName(node);
      const isCalled =
        parent?.type === "CallExpression" && parent.callee === node;
      if (name === "Deno.build.os") replace(node, "os");
      if (name === "Deno.pid") replace(node, "process.pid");
      if (
        readsFileInfo &&
        !isCalled &&
        ["isFile", "isDirectory"].includes(node.property.name)
      ) {
        insert(node.end, "()");
      }
    }
    if (startsServer && isServerAddress(node)) {
      edits.push({
        start: node.expression.object.end,
        end: node.end,
        text: "",
      });
    }
    if (node.type !== "CallExpression") return;

    const { callee, arguments: args } = node;
    const name = memberName(callee);
    if (name === "Deno.env.get") {
      const literal = /^"(\w+)"$/.exec(
        source.slice(args[0].start, args[0].end),
      );
      if (literal) {
        replace(node, `process.env.${literal[1]}`);
      } else {
        edits.push({
          start: node.start,
          end: args[0].start,
          text: "process.env[",
        });
        edits.push({ start: args[0].end, end: node.end, text: "]" });
      }
    } else if (name === "Deno.env.set") {
      replace(callee, "vi.stubEnv");
    } else if (name === "Deno.env.delete") {
      replace(callee, "vi.stubEnv");
      insert(args[0].end, ", undefined");
    } else if (name === "Deno.makeTempDir") {
      replace(node, "makeTempDir()");
    } else if (name in FILE_FUNCTIONS) {
      replace(callee, FILE_FUNCTIONS[name]);
      if (name === "Deno.readTextFile") insert(args[0].end, `, "utf8"`);
    } else if (name === "Deno.serve" && isServeOptions(args)) {
      const isReturned = parent?.type === "ReturnStatement";
      replace(callee, isReturned ? "serveHttp" : "await serveHttp");
      if (isReturned) {
        const caller = ancestors.findLast((a) => a.type.includes("Function"));
        if (caller?.id) serverFunctions.add(caller.id.name);
      }
      const { properties } = args[0];
      properties.forEach((property: AstNode, i: number) => {
        if (property.key.name !== "onListen") return;
        const isFirst = i === 0;
        edits.push({
          start: isFirst ? property.start : properties[i - 1].end,
          end: isFirst ? properties[1].start : property.end,
          text: "",
        });
      });
    } else if (
      startsServer &&
      callee.type === "MemberExpression" &&
      callee.property.name === "shutdown"
    ) {
      replace(callee.property, "stop");
    }
  });

  walk(program, (node) => {
    if (
      node.type === "CallExpression" &&
      serverFunctions.has(node.callee.name)
    ) {
      insert(node.start, "await ");
    }
  });
  return applyEdits(source, edits);
}

function convertTests(source: string): string {
  const edits: Edit[] = [];
  walk(parse(source), (node) => {
    if (node.type !== "CallExpression") return;
    const name = memberName(node.callee);
    const hook = HOOKS.find((hookName) => name === `Deno.test.${hookName}`);
    if (hook) {
      edits.push({
        start: node.callee.start,
        end: node.callee.end,
        text: hook,
      });
    }
    if (name === "Deno.test") {
      const text = convertTest(source, node);
      if (text !== null) edits.push({ start: node.start, end: node.end, text });
    }
  });
  return applyEdits(source, edits);
}

/** Returns `null` for a call it does not know how to convert. */
function convertTest(source: string, call: AstNode): string | null {
  const args: AstNode[] = call.arguments;
  const text = (node: AstNode) => source.slice(node.start, node.end);
  const options = args.find((arg) => arg.type === "ObjectExpression");
  const properties = new Map<string, AstNode>(
    (options?.properties ?? []).map((p: AstNode) => [p.key?.name, p]),
  );
  if ([...properties.keys()].some((key) => !TEST_OPTIONS.includes(key))) {
    return null;
  }

  const others = args.filter((arg) => arg !== options);
  const hasNameAndFunctionOnly =
    others.length +
      Number(properties.has("name")) +
      Number(properties.has("fn")) ===
    2;
  if (!hasNameAndFunctionOnly) return null;
  const name = properties.get("name")?.value ?? others[0];
  const fn = properties.get("fn") ?? others[others.length - 1];
  const usesTestContext = (fn.value ?? fn).params?.length > 0;
  if (usesTestContext) return null;

  const ignore = properties.get("ignore")?.value;
  const isAlwaysIgnored = ignore?.type === "Literal" && ignore.value === true;
  let test = "test";
  if (isAlwaysIgnored) test = "test.skip";
  else if (ignore) test = `test.skipIf(${text(ignore)})`;

  const comments = options ? commentsBetween(source, options) : [];
  return [
    ...comments,
    `${test}(${text(name)}, ${functionText(source, fn)})`,
  ].join("\n");
}

/** Turns `async fn() {}` and `fn: async () => {}` into a function expression. */
function functionText(source: string, fn: AstNode): string {
  if (fn.type !== "Property") return source.slice(fn.start, fn.end);
  const { value } = fn;
  if (!fn.method) return source.slice(value.start, value.end);
  const body = source.slice(value.body.start, value.body.end);
  return `${value.async ? "async " : ""}() => ${body}`;
}

/** Comments that are beside the properties of `object`, not inside them. */
function commentsBetween(source: string, object: AstNode): string[] {
  const comments: string[] = [];
  let position = object.start;
  for (const next of [...object.properties, { start: object.end, end: 0 }]) {
    const gap = source.slice(position, next.start);
    comments.push(...(gap.match(/\/\/.*|\/\*[^]*?\*\//g) ?? []));
    position = next.end;
  }
  return comments;
}

function importsFor(source: string, supportPath: string): Map<string, string> {
  const program = parse(source);
  const used = new Set<string>();
  walk(program, (node, ancestors) => {
    const parent = ancestors.at(-1);
    if (node.type === "CallExpression") used.add(rootName(node.callee));
    if (isReference(node, parent)) used.add(node.name);
  });
  const listUsed = (names: string[]) => names.filter((name) => used.has(name));

  const imports = new Map<string, string>();
  const add = (names: string[], from: string) => {
    for (const name of names) {
      imports.set(name, `import { ${names.join(", ")} } from "${from}";`);
    }
  };
  if (/\bfs\.(writeFile|readFile|mkdir|rm|stat)\(/.test(source)) {
    imports.set("fs", `import * as fs from "node:fs/promises";`);
  }
  add(listUsed([...HOOKS, "test", "vi"].sort()), "vitest");
  add(listUsed(["os", "serveHttp"]), "@modmux/platform");
  add(listUsed(["makeTempDir"]), `${supportPath}/temp-dir.ts`);
  return imports;
}

function insertImports(source: string, imports: Map<string, string>): string {
  if (imports.size === 0) return source;
  const lines = [...new Set(imports.values())];
  const first = parse(source).body.find(
    (node: AstNode) => node.type === "ImportDeclaration",
  );
  const at = first?.start ?? 0;
  return `${source.slice(0, at)}${lines.join("\n")}\n${source.slice(at)}`;
}

function findFollowUps(code: string, imports: Map<string, string>): string[] {
  const followUps: string[] = [];
  const declared = new Set<string>();
  walk(parse(code), (node, ancestors) => {
    if (node.type === "VariableDeclarator" || node.type.includes("Function")) {
      if (node.id?.name) declared.add(node.id.name);
    }
    const line = code.slice(0, node.start).split("\n").length;
    const call = node.type === "CallExpression" ? memberName(node.callee) : "";
    if (UNDONE_AFTER_A_TEST.includes(call) && runsBeforeTests(ancestors)) {
      followUps.push(
        `line ${line}: ${call} only works in a test or beforeEach`,
      );
    }
    if (node.type !== "Identifier" || node.name !== "Deno") return;
    const parent = ancestors.at(-1);
    const name =
      parent?.type === "MemberExpression" ? memberName(parent) : "Deno";
    followUps.push(`line ${line}: ${name} is not converted`);
  });
  const added = [...imports.keys()];
  if (/\bprocess\.(env|pid)\b/.test(code)) added.push("process");
  for (const name of added) {
    if (declared.has(name)) {
      followUps.push(`"${name}" is also declared in this file`);
    }
  }
  return followUps;
}

/** Whether code with these ancestors runs at module level or in beforeAll. */
function runsBeforeTests(ancestors: AstNode[]): boolean {
  return (
    !ancestors.some((node) => node.type.includes("Function")) ||
    ancestors.some((node) => node.callee?.name === "beforeAll")
  );
}

function parse(source: string): AstNode {
  return parseAst(source, { lang: "ts" }) as unknown as AstNode;
}

function walk(
  node: AstNode,
  visit: (node: AstNode, ancestors: AstNode[]) => void,
  ancestors: AstNode[] = [],
): void {
  visit(node, ancestors);
  for (const child of Object.values(node).flat()) {
    if (typeof child?.type === "string") {
      walk(child, visit, [...ancestors, node]);
    }
  }
}

/** `a.b.c` for a chain of plain names, otherwise an empty string. */
function memberName(node: AstNode): string {
  if (node.type === "Identifier") return node.name;
  if (node.type !== "MemberExpression" || node.computed) return "";
  const object = memberName(node.object);
  return object && `${object}.${node.property.name}`;
}

function rootName(node: AstNode): string {
  return memberName(node).split(".")[0];
}

/** Whether `node` reads a variable, rather than naming a property. */
function isReference(node: AstNode, parent?: AstNode): boolean {
  if (node.type !== "Identifier") return false;
  if (parent?.type === "MemberExpression") return parent.object === node;
  return parent?.type !== "Property" || parent.value === node;
}

/** Matches `server.addr as Deno.NetAddr`. */
function isServerAddress(node: AstNode): boolean {
  return (
    node.type === "TSAsExpression" &&
    node.expression.type === "MemberExpression" &&
    node.expression.property.name === "addr"
  );
}

function isServeOptions(args: AstNode[]): boolean {
  if (args.length !== 1 || args[0].type !== "ObjectExpression") return false;
  const names = args[0].properties.map((p: AstNode) => p.key?.name);
  return ["hostname", "port", "handler"].every((name) => names.includes(name));
}

function applyEdits(source: string, edits: Edit[]): string {
  let result = source;
  let editedFrom = source.length;
  for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) {
    if (end > editedFrom) throw new Error(`overlapping edits at ${start}`);
    result = result.slice(0, start) + text + result.slice(end);
    editedFrom = start;
  }
  return result;
}

async function convertFile(path: string): Promise<void> {
  const target = vitestFileName(path);
  const source = await readFile(path, "utf8");
  if (!path.endsWith("_test.ts")) throw new Error("not a *_test.ts file");
  if (!source.includes("Deno.test")) {
    throw new Error("it has no tests, and Vitest fails on such a file");
  }
  if (existsSync(target)) throw new Error(`${target} already exists`);

  const support = fileURLToPath(new URL("../tests/support", import.meta.url));
  const supportPath = relative(dirname(path), support).replaceAll("\\", "/");
  const { code, followUps } = convertDenoTests(source, supportPath);
  await writeFile(path, code);
  await rename(path, target);
  console.log(target);
  for (const followUp of followUps) console.log(`  ${followUp}`);
}

if (import.meta.main) {
  for (const path of process.argv.slice(2)) {
    try {
      await convertFile(path);
    } catch (error) {
      console.error(`${path}: skipped, ${(error as Error).message}`);
      process.exitCode = 1;
    }
  }
}
