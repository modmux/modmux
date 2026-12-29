import { describe, expect, test } from "vitest";
import {
  convertDenoTests,
  vitestFileName,
} from "../../scripts/deno-test-to-vitest.ts";

const IMPORT = `import { assertEquals } from "@std/assert";\n`;

/** Converts `source` as a file in tests/unit/ and drops the imports. */
function convert(source: string): string {
  const { code } = convertDenoTests(IMPORT + source, "../support");
  return code.slice(code.indexOf(IMPORT) + IMPORT.length);
}

function importsOf(source: string): string[] {
  const { code } = convertDenoTests(IMPORT + source, "../support");
  return code.slice(0, code.indexOf(IMPORT)).trim().split("\n");
}

function followUps(source: string): string[] {
  return convertDenoTests(source, "../support").followUps;
}

describe("Deno.test", () => {
  test.each([
    [
      "name and function",
      `Deno.test("a — b", async () => {});`,
      `test("a — b", async () => {});`,
    ],
    [
      "options that only configure sanitizers",
      `Deno.test("a", { sanitizeOps: false }, () => {});`,
      `test("a", () => {});`,
    ],
    [
      "a condition in the options",
      `Deno.test("a", { ignore: Deno.build.os !== "linux" }, () => {});`,
      `test.skipIf(os !== "linux")("a", () => {});`,
    ],
    [
      "an object with a method",
      `Deno.test({ name: "a", async fn() { await b(); } });`,
      `test("a", async () => { await b(); });`,
    ],
    [
      "an object with a function and a comment",
      `Deno.test({\n  name: "a",\n  ignore: true, // TODO: enable\n  fn: async () => {},\n});`,
      `// TODO: enable\ntest.skip("a", async () => {});`,
    ],
    [
      "options with a separate function",
      `Deno.test({ name: "a", ignore: true }, () => {});`,
      `test.skip("a", () => {});`,
    ],
    ["a hook", `Deno.test.afterEach(reset);`, `afterEach(reset);`],
  ])("converts %s", (_name, source, expected) => {
    expect(convert(source)).toBe(expected);
  });

  test.each([
    ["options it does not know", `Deno.test("a", { only: true }, () => {});`],
    ["options in a variable", `Deno.test("a", options, () => {});`],
    [
      "a method that uses the test context",
      `Deno.test({ name: "a", async fn(t) { await t.step("b", c); } });`,
    ],
    [
      "a function that uses the test context",
      `Deno.test("a", async (t) => { await t.step("b", c); });`,
    ],
  ])("leaves %s, and reports it", (_name, source) => {
    expect(convert(source)).toBe(source);
    expect(followUps(source)).toStrictEqual([
      "line 1: Deno.test is not converted",
    ]);
  });
});

describe("Deno APIs", () => {
  test.each([
    [`Deno.env.get("HOME")`, `process.env.HOME`],
    [`Deno.env.get(name)`, `process.env[name]`],
    [
      `Deno.env.set("A", Deno.env.get("B")!)`,
      `vi.stubEnv("A", process.env.B!)`,
    ],
    [`Deno.env.delete("A")`, `vi.stubEnv("A", undefined)`],
    [`await Deno.makeTempDir({ prefix: "a" })`, `await makeTempDir()`],
    [`await Deno.readTextFile(path)`, `await fs.readFile(path, "utf8")`],
    [`await Deno.writeTextFile(path, "a")`, `await fs.writeFile(path, "a")`],
    [
      `await Deno.remove(dir, { recursive: true })`,
      `await fs.rm(dir, { recursive: true })`,
    ],
    [
      `(await Deno.stat(path)).isDirectory`,
      `(await fs.stat(path)).isDirectory()`,
    ],
    ["Deno.pid", "process.pid"],
  ])("converts %s", (source, expected) => {
    expect(convert(source)).toBe(expected);
  });

  test("converts a server, and awaits the function that starts it", () => {
    const source = `
function server() {
  return Deno.serve({ port: 0, hostname: "127.0.0.1", handler, onListen: () => {} });
}
const s = server();
const { port } = s.addr as Deno.NetAddr;
await s.shutdown();`;
    expect(convert(source)).toBe(`
function server() {
  return serveHttp({ port: 0, hostname: "127.0.0.1", handler });
}
const s = await server();
const { port } = s;
await s.stop();`);
  });

  test("removes onListen when it comes first", () => {
    const options = `port: 0, hostname: "127.0.0.1", handler`;
    expect(
      convert(`await using(Deno.serve({ onListen: () => {}, ${options} }));`),
    ).toBe(`await using(await serveHttp({ ${options} }));`);
  });

  test("reports what it cannot convert, with the new line number", () => {
    const source = `Deno.test("a", () => {\n  new Deno.Command("b");\n});`;
    expect(followUps(source)).toStrictEqual([
      "line 3: Deno.Command is not converted",
    ]);
  });

  test.each([
    [`Deno.env.set("A", "b");`, "vi.stubEnv"],
    [`Deno.test.beforeAll(() => { Deno.env.delete("A"); });`, "vi.stubEnv"],
    [`const dir = await Deno.makeTempDir();`, "makeTempDir"],
  ])(
    "reports a change that would not last until the tests: %s",
    (source, name) => {
      expect(followUps(source)).toStrictEqual([
        expect.stringContaining(`${name} only works in a test or beforeEach`),
      ]);
    },
  );

  test("reports a name that hides one it added", () => {
    const source = `Deno.test("a", () => {\n  const process = Deno.pid;\n});`;
    expect(followUps(source)).toStrictEqual([
      `"process" is also declared in this file`,
    ]);
  });
});

test("imports only what the converted tests use", () => {
  expect(importsOf(`Deno.test("a", () => {});`)).toStrictEqual([
    `import { test } from "vitest";`,
  ]);
  expect(
    importsOf(
      `Deno.test("a", async () => { Deno.env.delete(Deno.build.os); await Deno.mkdir(await Deno.makeTempDir()); });`,
    ),
  ).toStrictEqual([
    `import * as fs from "node:fs/promises";`,
    `import { test, vi } from "vitest";`,
    `import { os } from "@modmux/platform";`,
    `import { makeTempDir } from "../support/temp-dir.ts";`,
  ]);
});

test("names the new file in kebab case", () => {
  expect(vitestFileName("tests/unit/daemon_tls_test.ts")).toBe(
    "tests/unit/daemon-tls.test.ts",
  );
});
