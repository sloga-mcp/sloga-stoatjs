/**
 * Encrypted direct message marks: the list and clear routes.
 *
 * - `client.fetchEncryptedDmMarks` sends `GET /e2ee/dm_marks` with no body
 *   and no ticket, resolves to the reply's `channels`, and throws on any
 *   reply that is not `{ channels: string[] }`.
 * - `client.clearEncryptedDmMark` sends `DELETE /e2ee/dm_marks/{id}` with
 *   the MFA ticket and no body, with the channel id encoded as one path
 *   segment.
 * - Both reject with the parsed API error body.
 *
 * Run from the package root:
 *
 *   node --test --conditions=browser test/encryptedDmMarks.test.ts
 *
 * To run the same cases against another `src/` tree, set `STOATJS_SRC`
 * (see loadSrc.ts).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { loadSrc } from "./loadSrc.ts";

type ClientModule = typeof import("../src/Client.ts");

const { Client } = await loadSrc<ClientModule>("Client.ts");

// Passing a configuration stops the constructor fetching `/` for one
const CONFIG = {
  revolt: "test",
  features: {
    autumn: { enabled: true, url: "http://autumn.test" },
    january: { enabled: false, url: "" },
  },
  ws: "ws://127.0.0.1:9",
  app: "",
  vapid: "",
  build: {},
};

const API = "https://stoat.chat/api";
const DM = "01K7E000000000000000000004";
const OTHER_DM = "01K7E00000000000000000000E";

type FetchCall = {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
};

/** The two methods under test, typed here so an older tree still loads */
type MarkClient = {
  fetchEncryptedDmMarks: () => Promise<string[]>;
  clearEncryptedDmMark: (channelId: string, ticket: string) => Promise<void>;
};

function headerRecord(headers: unknown): Record<string, string> {
  if (!headers) return {};
  const entries =
    headers instanceof Headers
      ? [...headers.entries()]
      : Object.entries(headers as Record<string, string>);
  return Object.fromEntries(
    entries.map(([key, value]) => [key.toLowerCase(), String(value)]),
  );
}

/**
 * A fresh offline client whose `fetch` records every request and answers
 * each with `status` and `reply` (`undefined` = no body).
 */
function setup(reply: unknown, status = 200) {
  const fetches: FetchCall[] = [];
  globalThis.fetch = ((url: unknown, init?: RequestInit) => {
    fetches.push({
      method: String(init?.method ?? "GET").toUpperCase(),
      url: String(url),
      headers: headerRecord(init?.headers),
      body: init?.body,
    });
    return Promise.resolve(
      reply === undefined
        ? new Response(null, { status })
        : new Response(JSON.stringify(reply), {
            status,
            headers: { "content-type": "application/json" },
          }),
    );
  }) as never;

  const client = new Client({ autoReconnect: false }, CONFIG as never);
  return { client: client as unknown as MarkClient, fetches };
}

/** Settle a promise within `ms`, so a call stuck on a request still fails. */
async function settle<T>(
  run: () => Promise<T> | T,
  ms = 500,
): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("call did not settle")), ms);
  });
  try {
    // `run` is called inside the try so a synchronous throw counts too
    return { ok: true, value: await Promise.race([run(), timeout]) };
  } catch (error) {
    return { ok: false, error };
  } finally {
    clearTimeout(timer);
  }
}

// ----- list ------------------------------------------------------------------

test("fetchEncryptedDmMarks sends GET /e2ee/dm_marks and returns the channels", async () => {
  for (const channels of [[DM, OTHER_DM], []]) {
    const h = setup({ channels });

    const result = await settle(() => h.client.fetchEncryptedDmMarks());
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(result.value, channels);

    assert.equal(h.fetches.length, 1);
    const [call] = h.fetches;
    assert.equal(call.method, "GET");
    assert.equal(call.url, `${API}/e2ee/dm_marks`);
    assert.equal(call.body, undefined);
    assert.equal(call.headers["x-mfa-ticket"], undefined);
    assert.equal(call.headers["content-type"], undefined);
  }
});

// Control: returning `reply.channels` unchecked resolves every row; checking
// only `Array.isArray` resolves the last three
const BAD_LISTS: [string, unknown][] = [
  ["no body", undefined],
  ["null", null],
  ["an empty object", {}],
  ["a bare array", [DM]],
  ["channels as a string", { channels: DM }],
  ["channels as an object", { channels: { 0: DM } }],
  ["a number in channels", { channels: [DM, 4] }],
  ["null in channels", { channels: [null] }],
  ["an object in channels", { channels: [{ _id: DM }] }],
];

for (const [name, reply] of BAD_LISTS) {
  test(`fetchEncryptedDmMarks throws on an unexpected reply: ${name}`, async () => {
    const h = setup(reply, reply === undefined ? 204 : 200);

    const result = await settle(() => h.client.fetchEncryptedDmMarks());
    assert.ok(!result.ok, `resolved ${JSON.stringify(result)}`);
    assert.ok(result.error instanceof Error, String(result.error));
    assert.match(result.error.message, /\/e2ee\/dm_marks/);
  });
}

test("fetchEncryptedDmMarks rejects with the API error body", async () => {
  const body = { type: "FeatureDisabled", feature: "e2ee_dm_mark" };
  const h = setup(body, 400);

  const result = await settle(() => h.client.fetchEncryptedDmMarks());
  assert.ok(!result.ok, JSON.stringify(result));
  assert.deepEqual(result.error, body);
  assert.equal(h.fetches.length, 1);
});

// ----- clear -----------------------------------------------------------------

test("clearEncryptedDmMark sends DELETE /e2ee/dm_marks/{id} with the ticket", async () => {
  const h = setup(undefined, 204);

  const result = await settle(() =>
    h.client.clearEncryptedDmMark(DM, "ticket-token"),
  );
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(result.value, undefined);

  assert.equal(h.fetches.length, 1);
  const [call] = h.fetches;
  assert.equal(call.method, "DELETE");
  assert.equal(call.url, `${API}/e2ee/dm_marks/${DM}`);
  assert.equal(call.headers["x-mfa-ticket"], "ticket-token");
  assert.equal(call.body, undefined);
  assert.equal(call.headers["content-type"], undefined);
});

// Control: interpolating the id unencoded sends every row but the first to
// another path
const ODD_IDS: [string, string][] = [
  [DM, DM],
  ["../only", "..%2Fonly"],
  ["a/b", "a%2Fb"],
  ["x?y=1#z", "x%3Fy%3D1%23z"],
  ["a b%", "a%20b%25"],
];

test("clearEncryptedDmMark encodes the channel id as one path segment", async () => {
  for (const [channelId, segment] of ODD_IDS) {
    const h = setup(undefined, 204);

    const result = await settle(() =>
      h.client.clearEncryptedDmMark(channelId, "ticket-token"),
    );
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(h.fetches.length, 1, channelId);
    assert.equal(
      h.fetches[0].url,
      `${API}/e2ee/dm_marks/${segment}`,
      channelId,
    );
  }
});

test("clearEncryptedDmMark rejects with the API error body", async () => {
  for (const [body, status] of [
    [{ type: "EncryptionRequired", side: "dm" }, 403],
    [{ type: "NotFound" }, 404],
    [{ type: "FeatureDisabled", feature: "e2ee_dm_mark" }, 400],
  ] as const) {
    const h = setup(body, status);

    const result = await settle(() =>
      h.client.clearEncryptedDmMark(DM, "ticket-token"),
    );
    assert.ok(!result.ok, JSON.stringify(result));
    assert.deepEqual(result.error, body);
    assert.equal(h.fetches.length, 1);
  }
});
