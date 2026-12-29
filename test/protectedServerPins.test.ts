/**
 * The list of Protected servers is one-way, per device, and survives a
 * store that is corrupt, refuses writes or was cleared.
 *
 * `client.protectedServers` keeps a server Protected for this client once it
 * was seen so. These cases pin that the list has no removal, that `has`
 * answers from every account's stored list while writes stay per account,
 * that a write that didn't land is reported, that a channel is only ever
 * tied to a server by an object that names it, and that plain writes wait
 * for the native list where there can be one.
 *
 * "Control:" lines name the change to the source that makes a case fail.
 *
 * Run from the package root:
 *
 *   node --test --conditions=browser test/protectedServerPins.test.ts
 *
 * To run the same cases against another `src/` tree, set `STOATJS_SRC`
 * (see loadSrc.ts).
 */
import { createEffect, createRoot } from "solid-js";

import assert from "node:assert/strict";
import { test } from "node:test";

import { loadSrc } from "./loadSrc.ts";

type PinsModule = typeof import("../src/lib/protectedServerPins.ts");

const {
  ProtectedServerPins,
  parseProtectedServerChannels,
  protectedServerChannelsKey,
  protectedServerPinsKey,
  shellHasNativeStore,
} = await loadSrc<PinsModule>("lib/protectedServerPins.ts");

const U1 = "01K6P000000000000000000001";
const U2 = "01K6P000000000000000000002";
const S1 = "01K6P000000000000000000011";
const S2 = "01K6P000000000000000000012";
const PLAIN = "01K6P000000000000000000013";
const C1 = "01K6P000000000000000000021";
const C2 = "01K6P000000000000000000022";
const C3 = "01K6P000000000000000000023";

function memory(seed: Record<string, string> = {}) {
  const data = new Map(Object.entries(seed));
  return {
    data,
    refuses: false,
    ignores: false,
    getItem(key: string) {
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      if (this.refuses) throw new Error("QuotaExceededError");
      if (!this.ignores) data.set(key, value);
    },
    get length() {
      return data.size;
    },
    key(index: number) {
      return [...data.keys()][index] ?? null;
    },
  };
}

type Store = ReturnType<typeof memory>;

/** A list over `storage`; `held` names the server of each held channel. */
function pins(
  storage: Store,
  held: Record<string, string> = {},
  native = false,
) {
  let changes = 0;
  const set = new ProtectedServerPins({
    storage,
    native,
    heldServerOf: (id) => held[id],
    onChange: () => void changes++,
  });
  return { set, changes: () => changes };
}

const stored = (storage: Store, user: string): unknown =>
  JSON.parse(storage.data.get(protectedServerPinsKey(user)) ?? "null");
const storedChannels = (storage: Store, user: string): unknown =>
  JSON.parse(storage.data.get(protectedServerChannelsKey(user)) ?? "null");

test("a server is listed for good and stored for the loaded account", () => {
  // Control: `add` returns before `#persist` -> the store stays empty
  const storage = memory();
  const { set } = pins(storage);
  set.loadFor(U1);
  assert.equal(set.has(S1), false);
  set.add(S1);
  assert.equal(set.has(S1), true);
  assert.deepEqual(set.all(), [S1]);
  assert.deepEqual(stored(storage, U1), [S1]);
  assert.equal(set.storeFailed, false);

  for (const name of ["remove", "delete", "clear"]) {
    assert.equal((set as unknown as Record<string, unknown>)[name], undefined);
  }

  // A new page over the same store
  assert.equal(pins(storage).set.has(S1), true);
});

test("another account changes where writes go, and drops nothing", () => {
  // Control: `loadFor` without `#own.clear()` -> `all` still lists S1
  const storage = memory();
  const { set } = pins(storage, { [C1]: S1 });
  set.loadFor(U1);
  set.add(S1);
  set.bindChannel(C1, S1);

  set.loadFor(U2);
  assert.equal(set.has(S1), true);
  assert.equal(set.serverOf(C1), S1);
  assert.deepEqual(set.all(), []);

  set.add(S2);
  assert.deepEqual(stored(storage, U1), [S1]);
  assert.deepEqual(stored(storage, U2), [S2]);
});

test("every account's stored list counts, known user or not", () => {
  // Control: `#readDevice` skips the keys of other users -> has(S1) is false
  const storage = memory({
    [protectedServerPinsKey(U1)]: JSON.stringify([S1]),
    [protectedServerPinsKey(U2)]: "not json",
    [protectedServerChannelsKey(U1)]: JSON.stringify({ [C2]: S2 }),
  });
  const { set } = pins(storage);
  assert.equal(set.has(S1), true);
  // Only channels of a listed server are stored, so the entry lists it too
  assert.equal(set.has(S2), true);
  assert.equal(set.serverOf(C2), S2);
  assert.equal(set.any, true);
  assert.deepEqual(set.all(), []);

  // Stored later by another tab
  storage.data.set(protectedServerPinsKey(U2), JSON.stringify([PLAIN]));
  set.loadDevice();
  assert.equal(set.has(PLAIN), true);
});

test("a write that didn't persist is reported, and the server stays listed", () => {
  // Control: the `catch` of `#persist` leaves `storeFailed` alone -> false;
  // `loadFor` clearing `#ids` for another user -> S1 is forgotten
  for (const mode of ["refuses", "ignores"] as const) {
    const storage = memory();
    const { set } = pins(storage);
    set.loadFor(U1);
    storage[mode] = true;
    set.add(S1);
    assert.equal(set.has(S1), true, mode);
    assert.equal(set.storeFailed, true, mode);
    set.loadFor(U2);
    assert.equal(set.has(S1), true, mode);

    set.loadFor(U1);
    storage[mode] = false;
    // Seen again, as on every connect
    set.add(S1);
    assert.equal(set.storeFailed, false, mode);
    assert.deepEqual(stored(storage, U1), [S1], mode);
  }

  // No account yet is not stored either; it is once there is one
  const storage = memory();
  const early = pins(storage).set;
  early.add(S1);
  assert.equal(early.storeFailed, true);
  early.loadFor(U1);
  assert.equal(early.storeFailed, false);
  assert.deepEqual(stored(storage, U1), [S1]);
});

test("a store cleared while the page runs is written again", () => {
  // Control: `add` returns early for a server it holds -> stays cleared
  const storage = memory();
  const { set } = pins(storage);
  set.loadFor(U1);
  set.add(S1);
  storage.data.clear();
  set.add(S1);
  assert.deepEqual(stored(storage, U1), [S1]);
});

test("only a held channel object ties a channel to a server", () => {
  // Control: `bindChannel` without the `#heldServerOf` check -> C2 is bound
  const { set } = pins(memory(), { [C1]: S1, [C2]: PLAIN });
  set.loadFor(U1);
  set.add(S1);

  // An address: a listed server with an ordinary, or an unknown, channel
  set.bindChannel(C2, S1);
  set.bindChannel(C3, S1);
  assert.equal(set.serverOf(C2), undefined);
  assert.equal(set.serverOf(C3), undefined);

  set.bindChannel(C1, S1);
  assert.equal(set.serverOf(C1), S1);
});

test("a channel of a listed server never moves to another", () => {
  // Control: `#remember` always sets -> C1 follows the later object
  const storage = memory();
  const held: Record<string, string> = { [C1]: S1 };
  const { set } = pins(storage, held);
  set.loadFor(U1);
  set.add(S1);
  set.bindChannel(C1, S1);
  held[C1] = PLAIN;
  set.bindChannel(C1, PLAIN);
  assert.equal(set.serverOf(C1), S1);
  assert.deepEqual(storedChannels(storage, U1), { [C1]: S1 });
  assert.equal(pins(storage).set.serverOf(C1), S1);

  // From an ordinary server to a listed one, it does
  held[C2] = PLAIN;
  set.bindChannel(C2, PLAIN);
  assert.equal(set.serverOf(C2), PLAIN);
  held[C2] = S1;
  set.bindChannel(C2, S1);
  assert.equal(set.serverOf(C2), S1);
});

test("channels are stored once their server is listed, also ones seen before", () => {
  // Control: `#persist` without the loop over `#servers` -> C1 isn't stored
  const storage = memory();
  const { set, changes } = pins(storage, { [C1]: S1, [C2]: PLAIN });
  set.loadFor(U1);
  set.bindChannel(C1, S1);
  set.bindChannel(C2, PLAIN);
  assert.equal(storedChannels(storage, U1), null);
  assert.equal(changes(), 0);

  set.add(S1);
  assert.deepEqual(storedChannels(storage, U1), { [C1]: S1 });
  assert.equal(changes(), 1);
});

test("a list another tab wrote is read at once", () => {
  // Control: the constructor without `followOtherTabs` -> S1 stays unknown;
  // the listener without its key check -> PLAIN's key counts as well
  const storage = memory();
  const listeners = new Set<(event: { key?: string | null }) => void>();
  let changes = 0;
  const set = new ProtectedServerPins({
    storage,
    native: false,
    events: {
      addEventListener: (_, listener) => void listeners.add(listener),
      removeEventListener: (_, listener) => void listeners.delete(listener),
    },
    onChange: () => void changes++,
  });
  assert.equal(listeners.size, 1);
  const tell = (key?: string | null) => {
    for (const listener of listeners) listener({ key });
  };

  storage.data.set(protectedServerPinsKey(U2), JSON.stringify([S1]));
  tell("theme");
  assert.deepEqual([set.has(S1), changes], [false, 0]);
  tell(protectedServerPinsKey(U2));
  assert.deepEqual([set.has(S1), changes], [true, 1]);
  assert.deepEqual(set.all(), [], "stored for the other account only");

  storage.data.set(
    protectedServerChannelsKey(U1),
    JSON.stringify({ [C1]: S2 }),
  );
  tell(protectedServerChannelsKey(U1));
  assert.deepEqual([set.has(S2), set.serverOf(C1)], [true, S2]);

  // Emptied over there: nothing is dropped here
  storage.data.clear();
  tell(null);
  assert.deepEqual([set.has(S1), set.has(S2)], [true, true]);
  storage.data.set(protectedServerPinsKey(U1), JSON.stringify([PLAIN]));
  tell(null);
  assert.equal(set.has(PLAIN), true);
});

test("a page's own storage events are the default", (t) => {
  // Control: `events ?? globalThis` without the default
  const page = globalThis as unknown as Record<string, unknown>;
  const names: string[] = [];
  page.addEventListener = (name: string) => void names.push(name);
  page.removeEventListener = () => {};
  t.after(() => {
    delete page.addEventListener;
    delete page.removeEventListener;
  });
  new ProtectedServerPins({ storage: memory(), native: false });
  assert.deepEqual(names, ["storage"]);
});

test("the native list is merged and opens the gate", () => {
  // Control: `setNative` only opens the gate -> has(S1) is false
  const storage = memory();
  const { set, changes } = pins(storage, {}, true);
  assert.equal(set.gate, "checking");
  set.loadFor(U1);
  set.setNative({ serverIds: [S1], channels: [[C1, S1]] });
  assert.equal(set.gate, "open");
  assert.equal(set.has(S1), true);
  assert.equal(set.serverOf(C1), S1);
  assert.equal(changes(), 1);
  // The store that lost them has them back
  assert.deepEqual(stored(storage, U1), [S1]);
  assert.deepEqual(storedChannels(storage, U1), { [C1]: S1 });

  // A later read adds, never removes
  set.setChecking();
  assert.equal(set.gate, "checking");
  set.setNative({ serverIds: [S2], channels: [] });
  assert.equal(set.has(S1) && set.has(S2), true);
  assert.equal(set.gate, "open");
});

test("no native list opens the gate and forgets nothing", () => {
  // Control: the "unavailable" arm returns without opening -> "checking"
  const { set } = pins(memory(), {}, true);
  set.add(S1);
  set.setNative("unavailable");
  assert.equal(set.gate, "open");
  assert.equal(set.has(S1), true);
});

test("something that is no answer keeps the gate shut", () => {
  // Control: without the shape check the gate opens on `undefined`
  for (const answer of [undefined, null, {}, [], "error", { serverIds: [] }]) {
    const { set } = pins(memory(), {}, true);
    set.setNative(answer as never);
    assert.equal(set.gate, "checking", String(JSON.stringify(answer)));
  }
});

test("the gate starts shut only in a shell with a native store", () => {
  // Control: `shellHasNativeStore` returns false -> the shells start open
  const page = globalThis as Record<string, unknown>;
  const shells: [string, unknown, boolean][] = [
    ["__TAURI__", { core: { invoke: () => {} } }, true],
    ["slogaShell", { e2ee: {} }, true],
    ["slogaShell", {}, false],
    [
      "Capacitor",
      { isNativePlatform: () => true, isPluginAvailable: () => true },
      true,
    ],
    ["Capacitor", { isNativePlatform: () => false }, false],
  ];

  assert.equal(shellHasNativeStore(), false);
  assert.equal(new ProtectedServerPins({ storage: memory() }).gate, "open");
  for (const [name, value, expected] of shells) {
    page[name] = value;
    try {
      assert.equal(shellHasNativeStore(), expected, name);
      assert.equal(
        new ProtectedServerPins({ storage: memory() }).gate,
        expected ? "checking" : "open",
      );
    } finally {
      delete page[name];
    }
  }
});

test("stored channels are read strictly", () => {
  assert.deepEqual(parseProtectedServerChannels(null), []);
  assert.deepEqual(parseProtectedServerChannels("{"), []);
  assert.deepEqual(parseProtectedServerChannels(JSON.stringify([C1])), []);
  assert.deepEqual(
    parseProtectedServerChannels(JSON.stringify({ [C1]: S1, [C2]: 5, "": S1 })),
    [[C1, S1]],
  );
});

test("has, serverOf, storeFailed and gate are reactive", (t) => {
  // Control: `#ids` as a plain Set -> no second reading
  let runs = 0;
  createRoot(() => createEffect(() => void runs++));
  if (runs === 0) return t.skip("needs --conditions=browser");

  const storage = memory();
  const { set } = pins(storage, { [C1]: S1 }, true);
  set.loadFor(U1);
  // One effect each, so none runs again only because another read changed
  const seen: Record<string, unknown[]> = {
    has: [],
    any: [],
    serverOf: [],
    storeFailed: [],
    gate: [],
  };
  createRoot(() => {
    createEffect(() => void seen.has.push(set.has(S1)));
    createEffect(() => void seen.any.push(set.any));
    createEffect(() => void seen.serverOf.push(set.serverOf(C1)));
    createEffect(() => void seen.storeFailed.push(set.storeFailed));
    createEffect(() => void seen.gate.push(set.gate));
  });
  storage.refuses = true;
  set.add(S1);
  set.bindChannel(C1, S1);
  set.setNative("unavailable");
  assert.deepEqual(seen, {
    has: [false, true],
    any: [false, true],
    serverOf: [undefined, S1],
    storeFailed: [false, true],
    gate: ["checking", "open"],
  });
});
