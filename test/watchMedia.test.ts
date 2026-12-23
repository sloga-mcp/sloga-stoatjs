/**
 * The wire shapes in `src/lib/watch.ts`.
 *
 * `node --test` strips types without checking them, so these cases hand small
 * snippets to the TypeScript compiler and look at the errors it reports. A
 * correct shape must give none; a wrong one must give the named error code.
 *
 * Run from the package root:
 *
 *   node --test --conditions=browser test/watchMedia.test.ts
 *
 * To run the same cases against another `src/` tree, such as a known-bad
 * control, set `STOATJS_SRC` to its absolute path (see loadSrc.ts).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { SRC_ROOT } from "./loadSrc.ts";

/** Error codes of `body`, compiled as a module inside `src/lib`. */
function errorsOf(body: string): number[] {
  // Never written to disk
  const fileName = fileURLToPath(new URL("lib/__snippet.ts", SRC_ROOT));
  const source = `
    import type { WatchMediaData } from "./watch.js";
    type Variant<P> = Extract<WatchMediaData, { provider: P }>;
    type Same<A, B> =
      (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2)
        ? true
        : false;
    export {};
    ${body}
  `;
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noEmit: true,
    types: [],
    lib: ["lib.es2022.d.ts"],
    skipLibCheck: true,
  };
  const host = ts.createCompilerHost(options);
  const { getSourceFile, fileExists } = host;
  host.fileExists = (name) => name === fileName || fileExists(name);
  host.getSourceFile = (name, languageVersion) =>
    name === fileName
      ? ts.createSourceFile(name, source, languageVersion)
      : getSourceFile(name, languageVersion);

  const program = ts.createProgram([fileName], options, host);
  return ts.getPreEmitDiagnostics(program).map((d) => d.code);
}

const NOT_ASSIGNABLE = 2322;
/** Unknown key; this code because `item_name` is a close match */
const UNKNOWN_KEY = 2561;

const SLOGA_TV = `
  provider: "sloga_tv",
  server_id: "01KD",
  item_id: "f27c",
  runtime_ms: 5400000,
  item_name: "",
`;

test("the Sloga TV variant has exactly the wire fields", () => {
  assert.deepEqual(
    errorsOf(`
      export const same: Same<Variant<"sloga_tv">, {
        provider: "sloga_tv";
        server_id: string;
        item_id: string;
        runtime_ms: number;
        item_name: string;
        server_url?: undefined;
      }> = true;
      export const media: WatchMediaData = { ${SLOGA_TV} };
    `),
    [],
  );
});

test("the YouTube and Jellyfin variants keep their shape", () => {
  assert.deepEqual(
    errorsOf(`
      export const youtube: Same<Variant<"youtube">, {
        provider: "youtube";
        video_id: string;
        title?: string;
      }> = true;
      export const jellyfin: Same<Variant<"jellyfin">, {
        provider: "jellyfin";
        server_url: string;
        server_id: string;
        item_id: string;
        item_name: string;
        item_kind: string;
        runtime_ms: number;
      }> = true;
      export const all: Same<
        WatchMediaData["provider"],
        "youtube" | "jellyfin" | "sloga_tv"
      > = true;
    `),
    [],
  );
});

test("code written for two providers still compiles", () => {
  assert.deepEqual(
    errorsOf(`
      export const key = (m: WatchMediaData): string =>
        m.provider === "youtube"
          ? m.video_id
          : \`\${m.server_url}:\${m.server_id}:\${m.item_id}:\${m.item_name}:\${m.runtime_ms}\`;
      export const url = (m: WatchMediaData): string | undefined =>
        m.provider === "jellyfin" ? m.server_url.trim() : undefined;
    `),
    [],
  );
});

for (const [name, body, code] of [
  [
    "a missing item id",
    `provider: "sloga_tv", server_id: "01KD", runtime_ms: 1, item_name: ""`,
    NOT_ASSIGNABLE,
  ],
  ["a server address", `${SLOGA_TV} server_url: "https://x"`, NOT_ASSIGNABLE],
  ["an item kind", `${SLOGA_TV} item_kind: "Movie"`, UNKNOWN_KEY],
  [
    "a runtime in words",
    SLOGA_TV.replace("5400000", `"5400000"`),
    NOT_ASSIGNABLE,
  ],
  ["another tag", SLOGA_TV.replace("sloga_tv", "plex"), NOT_ASSIGNABLE],
] as const) {
  test(`the Sloga TV variant refuses ${name}`, () => {
    assert.deepEqual(
      errorsOf(`export const media: WatchMediaData = { ${body} };`),
      [code],
    );
  });
}
