/**
 * The protected pin set is one-way, per user, and survives a corrupt or
 * unavailable store (plan D9a).
 *
 * `client.protectedPins` keeps a channel protected client-side once this
 * device has seen it protected, so a server that later omits or lowers the
 * flag cannot reopen the plaintext send path or the server-text surfaces.
 * These cases pin that the set has no removal, persists under
 * `protected-channel-pins:<userId>` only, merges with other tabs, keeps
 * working in memory when the store is corrupt or throws, and reports that
 * through `loadFailed`. `has` answers from every user's list on the device
 * and a change of user never empties it; writes and `all` stay per user.
 *
 * S4: a pin also holds `{ boundary, wiped }` under a second key,
 * `protected-channel-history:<userId>`. The boundary is set once, `wiped`
 * only goes to true, and the id list key keeps its format.
 *
 * Run from the package root:
 *
 *   node --test --conditions=browser test/protectedPins.test.ts
 *
 * To run the same cases against another `src/` tree, set `STOATJS_SRC`
 * (see loadSrc.ts).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { loadSrc } from "./loadSrc.ts";

type PinsModule = typeof import("../src/lib/protectedPins.ts");

const {
  ProtectedPinSet,
  protectedPinsKey,
  parseProtectedPins,
  protectedHistoryKey,
  parseProtectedHistory,
} = await loadSrc<PinsModule>("lib/protectedPins.ts");

const U1 = "01K6P000000000000000000001";
const U2 = "01K6P000000000000000000002";
const C1 = "01K6P000000000000000000003";
const C2 = "01K6P000000000000000000004";
const C3 = "01K6P000000000000000000005";
const B1 = "01K6P000000000000000000006";
const B2 = "01K6P000000000000000000007";

type MemoryStorage = {
  data: Map<string, string>;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  readonly length?: number;
  key?(index: number): string | null;
};

/** A store that lists its keys, like `localStorage`. */
function memory(seed: Record<string, string> = {}): MemoryStorage {
  const data = new Map(Object.entries(seed));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    get length() {
      return data.size;
    },
    key: (index) => [...data.keys()][index] ?? null,
  };
}

/** A store with `getItem` and `setItem` only. */
function bare(seed: Record<string, string> = {}): MemoryStorage {
  const data = new Map(Object.entries(seed));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
  };
}

function stored(storage: MemoryStorage, userId: string): unknown {
  const raw = storage.data.get(protectedPinsKey(userId));
  return raw === undefined ? undefined : JSON.parse(raw);
}

test("the storage key is per user", () => {
  assert.equal(protectedPinsKey(U1), `protected-channel-pins:${U1}`);
  assert.notEqual(protectedPinsKey(U1), protectedPinsKey(U2));
});

test("one-way: added pins stay and there is no way to remove one", () => {
  const storage = memory();
  const pins = new ProtectedPinSet(storage);
  pins.loadFor(U1);
  pins.add(C1);
  pins.add(C1);

  assert.equal(pins.has(C1), true);
  assert.deepEqual(pins.all(), [C1]);
  for (const name of ["remove", "delete", "clear"]) {
    assert.equal(
      (pins as unknown as Record<string, unknown>)[name],
      undefined,
      `ProtectedPinSet must not expose ${name}`,
    );
  }
  assert.deepEqual(stored(storage, U1), [C1]);

  // all() is a copy, so mutating it cannot unpin
  pins.all().pop();
  assert.equal(pins.has(C1), true);
});

test("pins persist under the user's key and reload in a fresh set", () => {
  const storage = memory();
  const first = new ProtectedPinSet(storage);
  first.loadFor(U1);
  first.add(C1);
  first.add(C2);

  const second = new ProtectedPinSet(storage);
  second.loadFor(U1);
  assert.equal(second.loadFailed, false);
  assert.deepEqual(second.all().sort(), [C1, C2].sort());
});

test("a change of user keeps every pin for has() and writes per user", () => {
  const storage = memory();
  const pins = new ProtectedPinSet(storage);
  pins.loadFor(U1);
  pins.add(C1);

  pins.loadFor(U2);
  assert.equal(pins.has(C1), true, "a pin is never dropped");
  assert.deepEqual(pins.all(), [], "all() follows the loaded user");
  pins.add(C2);

  assert.deepEqual(stored(storage, U1), [C1]);
  assert.deepEqual(stored(storage, U2), [C2]);
  assert.deepEqual(pins.all(), [C2]);
});

test("has() answers from every user's list on the device", () => {
  const storage = memory({
    [protectedPinsKey(U1)]: JSON.stringify([C1]),
    [protectedPinsKey(U2)]: JSON.stringify([C2]),
  });
  const pins = new ProtectedPinSet(storage);
  pins.loadFor(U2);

  assert.equal(pins.loadFailed, false);
  assert.equal(pins.has(C1), true, "another user's pin counts");
  assert.equal(pins.has(C2), true);
  assert.equal(pins.has(C3), false);
  assert.deepEqual(pins.all(), [C2]);
  // Nothing is copied between the lists
  assert.deepEqual(stored(storage, U1), [C1]);
  assert.deepEqual(stored(storage, U2), [C2]);
});

test("a user that was never seen on this device still gets the device's pins", () => {
  const storage = memory({ [protectedPinsKey(U1)]: JSON.stringify([C1]) });
  const before = new Map(storage.data);
  const pins = new ProtectedPinSet(storage);
  pins.loadFor(U2);

  assert.equal(pins.has(C1), true);
  assert.deepEqual(pins.all(), []);
  assert.deepEqual(storage.data, before, "nothing is written by a load");
});

test("pinning a channel another user pinned stores it for this user too", () => {
  const storage = memory({ [protectedPinsKey(U1)]: JSON.stringify([C1]) });
  const pins = new ProtectedPinSet(storage);
  pins.loadFor(U2);
  pins.add(C1);

  assert.deepEqual(stored(storage, U2), [C1]);
  assert.deepEqual(stored(storage, U1), [C1]);
  assert.deepEqual(pins.all(), [C1]);
});

test("loadDevice reads every list with no user and writes nothing", () => {
  const storage = memory({
    [protectedPinsKey(U1)]: JSON.stringify([C1]),
    [protectedPinsKey(U2)]: JSON.stringify([C2]),
    [protectedHistoryKey(U1)]: JSON.stringify({
      [C1]: { boundary: B1, wiped: false },
    }),
    unrelated: JSON.stringify([C3]),
  });
  const before = new Map(storage.data);
  const pins = new ProtectedPinSet(storage);
  pins.loadDevice();

  assert.equal(pins.has(C1), true);
  assert.equal(pins.has(C2), true);
  assert.equal(pins.has(C3), false, "only pin lists are read");
  assert.equal(pins.has(B1), false);
  assert.deepEqual(pins.all(), []);
  assert.deepEqual(pins.historyOf(C1), { boundary: B1, wiped: false });
  pins.add(C3);
  assert.equal(pins.setHistory(C3, { boundary: B2, wiped: false }), true);
  assert.deepEqual(storage.data, before, "nothing is written before a user");
});

test("a new set answers has() from the store before any load call", () => {
  const storage = memory({
    [protectedPinsKey(U1)]: JSON.stringify([C1]),
    [protectedHistoryKey(U1)]: JSON.stringify({
      [C1]: { boundary: B1, wiped: true },
    }),
  });
  const before = new Map(storage.data);
  const pins = new ProtectedPinSet(storage);

  assert.equal(pins.has(C1), true);
  assert.equal(pins.has(C2), false);
  assert.deepEqual(pins.historyOf(C1), { boundary: B1, wiped: true });
  assert.deepEqual(pins.all(), []);
  assert.deepEqual(storage.data, before);
});

test("loadDevice drops nothing held in memory", () => {
  const data = new Map<string, string>();
  const full = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem(): void {
      throw new Error("QuotaExceededError");
    },
    get length() {
      return data.size;
    },
    key: (index: number) => [...data.keys()][index] ?? null,
  };
  const pins = new ProtectedPinSet(full);
  pins.add(C1);
  pins.loadDevice();
  assert.equal(pins.has(C1), true, "added before a user");

  pins.loadFor(U1);
  pins.add(C2);
  assert.equal(pins.setHistory(C2, { boundary: B1, wiped: true }), true);
  pins.loadDevice();
  assert.equal(pins.has(C1), true);
  assert.equal(pins.has(C2), true, "the write failed, the pin stays");
  assert.deepEqual(pins.historyOf(C2), { boundary: B1, wiped: true });
});

test("every load reads the other lists again", () => {
  const storage = memory({ [protectedPinsKey(U1)]: JSON.stringify([C1]) });
  const pins = new ProtectedPinSet(storage);
  pins.loadFor(U1);
  assert.equal(pins.has(C2), false);

  // Another tab pins C2 under another account
  storage.setItem(protectedPinsKey(U2), JSON.stringify([C2]));
  storage.setItem(
    protectedHistoryKey(U2),
    JSON.stringify({ [C2]: { boundary: B2, wiped: true } }),
  );
  pins.loadFor(U1);

  assert.equal(pins.has(C2), true);
  assert.deepEqual(pins.historyOf(C2), { boundary: B2, wiped: true });
  assert.deepEqual(pins.all(), [C1]);
});

test("a list that throws on read does not stop the ones after it", () => {
  const U3 = "01K6P00000000000000000000A";
  const data = new Map<string, string>([
    [protectedPinsKey(U1), JSON.stringify([C1])],
    [protectedHistoryKey(U1), JSON.stringify({})],
    [protectedPinsKey(U2), JSON.stringify([C2])],
    [
      protectedHistoryKey(U2),
      JSON.stringify({ [C2]: { boundary: B2, wiped: true } }),
    ],
  ]);
  const storage = {
    getItem(key: string): string | null {
      if (key.endsWith(U1)) throw new Error("SecurityError");
      return data.get(key) ?? null;
    },
    setItem: (key: string, value: string) => void data.set(key, value),
    get length() {
      return data.size;
    },
    key: (index: number) => [...data.keys()][index] ?? null,
  };
  const pins = new ProtectedPinSet(storage);
  pins.loadFor(U3);

  assert.equal(pins.loadFailed, false);
  assert.equal(pins.has(C1), false);
  assert.equal(pins.has(C2), true);
  assert.deepEqual(pins.historyOf(C2), { boundary: B2, wiped: true });
});

test("an unreadable list of another user is skipped and left as it is", () => {
  const U3 = "01K6P00000000000000000000A";
  const storage = memory({
    [protectedPinsKey(U1)]: "{not json",
    [protectedPinsKey(U3)]: JSON.stringify([C1, 7, null]),
    [protectedPinsKey(U2)]: JSON.stringify([C2]),
  });
  const pins = new ProtectedPinSet(storage);
  pins.loadFor(U2);

  assert.equal(pins.loadFailed, false, "this user's own list is fine");
  assert.equal(pins.has(C2), true);
  assert.equal(pins.has(C1), true, "the readable ids of a damaged list count");
  assert.equal(storage.data.get(protectedPinsKey(U1)), "{not json");
  assert.equal(
    storage.data.get(protectedPinsKey(U3)),
    JSON.stringify([C1, 7, null]),
  );
});

test("a failing key listing keeps the lists read so far and this user's own", () => {
  const data = new Map<string, string>([
    [protectedPinsKey(U1), JSON.stringify([C1])],
    [protectedPinsKey(U2), JSON.stringify([C2])],
  ]);
  const keys = [...data.keys()];
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    length: 3,
    key(index: number): string | null {
      if (index > 0) throw new Error("SecurityError");
      return keys[index];
    },
  };
  const pins = new ProtectedPinSet(storage);
  assert.doesNotThrow(() => pins.loadDevice());
  assert.equal(pins.has(C1), true);

  assert.doesNotThrow(() => pins.loadFor(U2));
  assert.equal(pins.loadFailed, false);
  assert.equal(pins.has(C2), true);
});

test("a store that cannot list its keys is read for the loaded user only", () => {
  const storage = bare({
    [protectedPinsKey(U1)]: JSON.stringify([C1]),
    [protectedPinsKey(U2)]: JSON.stringify([C2]),
  });
  const pins = new ProtectedPinSet(storage);
  assert.doesNotThrow(() => pins.loadDevice());
  assert.equal(pins.has(C1), false);

  pins.loadFor(U2);
  assert.equal(pins.loadFailed, false);
  assert.equal(pins.has(C2), true);
  assert.equal(pins.has(C1), false);

  // Still never emptied by a change of user
  pins.loadFor(U1);
  assert.equal(pins.has(C2), true);
  assert.equal(pins.has(C1), true);
});

test("a pin that could not be stored survives a change of user", () => {
  const data = new Map<string, string>();
  const full = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem(): void {
      throw new Error("QuotaExceededError");
    },
    get length() {
      return data.size;
    },
    key: (index: number) => [...data.keys()][index] ?? null,
  };
  const pins = new ProtectedPinSet(full);
  pins.loadFor(U1);
  assert.doesNotThrow(() => pins.add(C1));
  assert.equal(data.size, 0);

  pins.loadFor(U2);
  assert.equal(pins.has(C1), true, "held in memory, never dropped");
  assert.deepEqual(pins.all(), []);
});

test("the history one user stored holds for every user of the device", () => {
  const storage = memory();
  const first = new ProtectedPinSet(storage);
  first.loadFor(U1);
  first.add(C1);
  assert.equal(first.setHistory(C1, { boundary: B1, wiped: true }), true);

  // U2 never pinned C1 itself
  for (const load of [
    (pins: ProtectedPinSet) => pins.loadFor(U2),
    (pins: ProtectedPinSet) => pins.loadDevice(),
    () => undefined,
  ]) {
    const second = new ProtectedPinSet(storage);
    load(second);
    assert.equal(second.has(C1), true);
    assert.deepEqual(second.historyOf(C1), { boundary: B1, wiped: true });
    assert.equal(second.setHistory(C1, { boundary: B2, wiped: false }), false);
    assert.equal(second.setHistory(C1, { boundary: B2, wiped: true }), false);
    assert.equal(second.setHistory(C1, { boundary: B1, wiped: false }), false);
    assert.deepEqual(second.historyOf(C1), { boundary: B1, wiped: true });
  }

  assert.deepEqual(JSON.parse(storage.data.get(protectedHistoryKey(U1))!), {
    [C1]: { boundary: B1, wiped: true },
  });
  assert.equal(storage.data.has(protectedHistoryKey(U2)), false);
});

test("a wipe another user stored raises this user's history", () => {
  const storage = memory({
    [protectedPinsKey(U1)]: JSON.stringify([C1]),
    [protectedPinsKey(U2)]: JSON.stringify([C1]),
    [protectedHistoryKey(U1)]: JSON.stringify({
      [C1]: { boundary: B1, wiped: false },
    }),
    [protectedHistoryKey(U2)]: JSON.stringify({
      [C1]: { boundary: B1, wiped: true },
    }),
  });
  const pins = new ProtectedPinSet(storage);
  pins.loadFor(U1);

  assert.deepEqual(pins.historyOf(C1), { boundary: B1, wiped: true });
  assert.equal(pins.setHistory(C1, { boundary: B1, wiped: false }), false);
  assert.equal(pins.setHistory(C1, { boundary: B1, wiped: true }), true);
});

test("stored boundaries that disagree read as wiped and take no history", () => {
  for (const user of [U1, U2, undefined]) {
    const storage = memory({
      [protectedPinsKey(U2)]: JSON.stringify([C1, C2]),
      [protectedHistoryKey(U2)]: JSON.stringify({
        [C1]: { boundary: B2, wiped: false },
      }),
      [protectedPinsKey(U1)]: JSON.stringify([C1, C2]),
      [protectedHistoryKey(U1)]: JSON.stringify({
        [C1]: { boundary: B1, wiped: false },
      }),
    });
    const pins = new ProtectedPinSet(storage);
    if (user) pins.loadFor(user);

    assert.equal(pins.historyOf(C1)?.wiped, true, `wiped for ${user}`);
    for (const history of [
      { boundary: B1, wiped: false },
      { boundary: B2, wiped: false },
      { boundary: B1, wiped: true },
      { boundary: B2, wiped: true },
    ]) {
      assert.equal(pins.setHistory(C1, history), false);
    }

    // The loaded user's store keeps its own boundary, now as wiped; the
    // other store is left as it is
    assert.equal(pins.setHistory(C2, { boundary: B2, wiped: false }), true);
    assert.deepEqual(
      (storedHistory(storage, U1) as Record<string, unknown>)[C1],
      { boundary: B1, wiped: user === U1 },
    );
    assert.deepEqual(
      (storedHistory(storage, U2) as Record<string, unknown>)[C1],
      { boundary: B2, wiped: user === U2 },
    );
  }
});

test("a load that finds a disagreement stores it as wiped for that user", () => {
  const storage = memory({
    [protectedPinsKey(U2)]: JSON.stringify([C1]),
    [protectedHistoryKey(U2)]: JSON.stringify({
      [C1]: { boundary: B2, wiped: false },
    }),
    [protectedPinsKey(U1)]: JSON.stringify([C1]),
    [protectedHistoryKey(U1)]: JSON.stringify({
      [C1]: { boundary: B1, wiped: false },
    }),
  });
  new ProtectedPinSet(storage).loadFor(U1);

  assert.deepEqual(storedHistory(storage, U1), {
    [C1]: { boundary: B1, wiped: true },
  });
  assert.deepEqual(storedHistory(storage, U2), {
    [C1]: { boundary: B2, wiped: false },
  });
});

test("a wipe under the held boundary does not undo a disagreement", () => {
  const U3 = "01K6P00000000000000000000A";
  const storage = memory({
    [protectedPinsKey(U1)]: JSON.stringify([C1]),
    [protectedHistoryKey(U1)]: JSON.stringify({
      [C1]: { boundary: B1, wiped: false },
    }),
    [protectedHistoryKey(U2)]: JSON.stringify({
      [C1]: { boundary: B2, wiped: false },
    }),
    [protectedHistoryKey(U3)]: JSON.stringify({
      [C1]: { boundary: B1, wiped: true },
    }),
  });
  const pins = new ProtectedPinSet(storage);
  pins.loadFor(U1);

  assert.equal(pins.setHistory(C1, { boundary: B1, wiped: true }), false);
  assert.equal(pins.setHistory(C1, { boundary: B2, wiped: true }), false);
});

/** A store whose reads or writes can be made to fail. */
function flaky() {
  const data = new Map<string, string>();
  const state = { failWrites: false, failReads: false };
  return {
    data,
    state,
    getItem(key: string): string | null {
      if (state.failReads) throw new Error("SecurityError");
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      if (state.failWrites) throw new Error("QuotaExceededError");
      data.set(key, value);
    },
    get length() {
      return data.size;
    },
    key: (index: number) => [...data.keys()][index] ?? null,
  };
}

test("a disagreement with a value held only in memory is stored as wiped", () => {
  const storage = flaky();
  const pins = new ProtectedPinSet(storage);
  pins.loadFor(U1);
  pins.add(C1);
  storage.state.failWrites = true;
  assert.equal(pins.setHistory(C1, { boundary: B1, wiped: true }), true);

  // Another tab stores a different boundary, then writes work again
  storage.state.failWrites = false;
  storage.data.set(
    protectedHistoryKey(U1),
    JSON.stringify({ [C1]: { boundary: B2, wiped: false } }),
  );
  assert.equal(pins.setHistory(C1, { boundary: B2, wiped: false }), false);
  assert.deepEqual(JSON.parse(storage.data.get(protectedHistoryKey(U1))!), {
    [C1]: { boundary: B2, wiped: true },
  });

  const reloaded = new ProtectedPinSet(storage);
  reloaded.loadFor(U1);
  assert.deepEqual(reloaded.historyOf(C1), { boundary: B2, wiped: true });
  assert.equal(reloaded.setHistory(C1, { boundary: B2, wiped: false }), false);
});

test("setHistory checks what every account has stored since the load", () => {
  for (const user of [U1, undefined]) {
    const storage = memory({ [protectedPinsKey(U1)]: JSON.stringify([C1]) });
    const pins = new ProtectedPinSet(storage);
    if (user) pins.loadFor(user);

    // Another window, under another account, stores the history
    storage.setItem(protectedPinsKey(U2), JSON.stringify([C1, C2]));
    storage.setItem(
      protectedHistoryKey(U2),
      JSON.stringify({
        [C1]: { boundary: B1, wiped: true },
        [C2]: { boundary: B1, wiped: true },
      }),
    );

    // C2 was pinned only after the load: it counts as pinned, and guarded
    assert.equal(pins.setHistory(C2, { boundary: B1, wiped: true }), true);
    assert.equal(pins.setHistory(C2, { boundary: B2, wiped: false }), false);
    assert.deepEqual(pins.historyOf(C2), { boundary: B1, wiped: true });
    assert.equal(pins.setHistory(C1, { boundary: B2, wiped: false }), false);
    assert.equal(pins.setHistory(C1, { boundary: B1, wiped: false }), false);
  }
});

test("loadDevice reads the other lists again after a user is loaded", () => {
  const storage = memory();
  const pins = new ProtectedPinSet(storage);
  pins.loadFor(U1);

  storage.setItem(protectedPinsKey(U2), JSON.stringify([C2]));
  pins.loadDevice();
  assert.equal(pins.has(C2), true);
});

test("a pin whose write failed is written at the next load of the same user", () => {
  const storage = flaky();
  const pins = new ProtectedPinSet(storage);
  pins.loadFor(U1);
  storage.state.failWrites = true;
  pins.add(C1);
  assert.equal(storage.data.has(protectedPinsKey(U1)), false);

  storage.state.failWrites = false;
  pins.loadFor(U1);
  assert.deepEqual(JSON.parse(storage.data.get(protectedPinsKey(U1))!), [C1]);
  assert.deepEqual(pins.all(), [C1]);
});

test("history another user stored survives a change of user with an unreadable store", () => {
  const U3 = "01K6P00000000000000000000A";
  const storage = flaky();
  storage.data.set(protectedPinsKey(U2), JSON.stringify([C1]));
  storage.data.set(
    protectedHistoryKey(U2),
    JSON.stringify({ [C1]: { boundary: B1, wiped: true } }),
  );
  const pins = new ProtectedPinSet(storage);
  pins.loadFor(U1);
  assert.deepEqual(pins.historyOf(C1), { boundary: B1, wiped: true });

  storage.state.failReads = true;
  pins.loadFor(U3);
  assert.equal(pins.loadFailed, true);
  assert.equal(pins.has(C1), true);
  assert.deepEqual(pins.historyOf(C1), { boundary: B1, wiped: true });
  assert.equal(pins.setHistory(C1, { boundary: B2, wiped: false }), false);
});

test("pins added before the first load are kept and written for that user", () => {
  const storage = memory({ [protectedPinsKey(U1)]: JSON.stringify([C1]) });
  const pins = new ProtectedPinSet(storage);
  pins.add(C2);
  assert.equal(storage.data.size, 1, "nothing is written before a user");

  pins.loadFor(U1);
  assert.deepEqual(pins.all().sort(), [C1, C2].sort());
  assert.deepEqual((stored(storage, U1) as string[]).sort(), [C1, C2].sort());
});

test("a write unions with pins another tab stored meanwhile", () => {
  const storage = memory();
  const pins = new ProtectedPinSet(storage);
  pins.loadFor(U1);
  pins.add(C1);

  // Another tab adds C2 directly to the store
  storage.setItem(protectedPinsKey(U1), JSON.stringify([C1, C2]));
  pins.add(C3);

  assert.deepEqual(
    (stored(storage, U1) as string[]).sort(),
    [C1, C2, C3].sort(),
  );
  assert.equal(pins.has(C2), true);
});

test("a corrupt store sets loadFailed and the set keeps working in memory", () => {
  for (const raw of ["{not json", '{"a":1}', "42", "null"]) {
    const storage = memory({ [protectedPinsKey(U1)]: raw });
    const pins = new ProtectedPinSet(storage);
    pins.loadFor(U1);

    assert.equal(pins.loadFailed, true, `loadFailed for ${raw}`);
    assert.deepEqual(pins.all(), []);
    pins.add(C1);
    assert.equal(pins.has(C1), true);
    assert.deepEqual(stored(storage, U1), [C1], `rewritten after ${raw}`);
  }
});

test("a partly corrupt list keeps the readable ids and flags loadFailed", () => {
  const storage = memory({
    [protectedPinsKey(U1)]: JSON.stringify([C1, 7, null, "", C2]),
  });
  const pins = new ProtectedPinSet(storage);
  pins.loadFor(U1);

  assert.equal(pins.loadFailed, true);
  assert.deepEqual(pins.all().sort(), [C1, C2].sort());
  assert.deepEqual(parseProtectedPins(JSON.stringify([C1])), {
    ids: [C1],
    corrupt: false,
  });
});

test("a store that throws leaves an in-memory set and loadFailed", () => {
  const throwing = {
    getItem(): string | null {
      throw new Error("SecurityError");
    },
    setItem(): void {
      throw new Error("QuotaExceededError");
    },
  };
  const pins = new ProtectedPinSet(throwing);
  pins.loadFor(U1);

  assert.equal(pins.loadFailed, true);
  assert.doesNotThrow(() => pins.add(C1));
  assert.equal(pins.has(C1), true);
});

test("no localStorage at all leaves an in-memory set and loadFailed", () => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw new Error("SecurityError");
    },
  });
  try {
    const pins = new ProtectedPinSet();
    pins.loadFor(U1);
    assert.equal(pins.loadFailed, true);
    pins.add(C1);
    assert.equal(pins.has(C1), true);
  } finally {
    if (saved) Object.defineProperty(globalThis, "localStorage", saved);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

// --- S4: the pre-protect history of a pin --------------------------------

function storedHistory(storage: MemoryStorage, userId: string): unknown {
  const raw = storage.data.get(protectedHistoryKey(userId));
  return raw === undefined ? undefined : JSON.parse(raw);
}

function pinned(storage: MemoryStorage, ...ids: string[]) {
  const pins = new ProtectedPinSet(storage);
  pins.loadFor(U1);
  for (const id of ids) pins.add(id);
  return pins;
}

test("pin history: stored under a second per-user key, and the id list key keeps its format", () => {
  assert.equal(protectedHistoryKey(U1), `protected-channel-history:${U1}`);
  assert.notEqual(protectedHistoryKey(U1), protectedPinsKey(U1));

  const storage = memory();
  const pins = pinned(storage, C1, C2);
  const listBefore = storage.data.get(protectedPinsKey(U1));
  assert.equal(pins.historyOf(C1), undefined);

  assert.equal(pins.setHistory(C1, { boundary: B1, wiped: false }), true);

  assert.deepEqual(pins.historyOf(C1), { boundary: B1, wiped: false });
  assert.equal(pins.historyOf(C2), undefined);
  assert.deepEqual(storedHistory(storage, U1), {
    [C1]: { boundary: B1, wiped: false },
  });
  // The id list is byte-for-byte what it was: an older build reads it
  assert.equal(storage.data.get(protectedPinsKey(U1)), listBefore);
  assert.deepEqual(stored(storage, U1), [C1, C2]);
  assert.equal(storage.data.size, 2);
});

test("pin history: only a pinned id takes one, and only a ULID boundary with a boolean wiped", () => {
  const storage = memory();
  const pins = pinned(storage, C1);

  assert.equal(pins.setHistory(C2, { boundary: B1, wiped: false }), false);
  assert.equal(pins.historyOf(C2), undefined);
  assert.equal(pins.has(C2), false, "setHistory never pins");

  for (const history of [
    { boundary: "", wiped: false },
    { boundary: B1.toLowerCase(), wiped: false },
    { boundary: B1.slice(0, 25), wiped: false },
    { boundary: 7, wiped: false },
    { boundary: B1, wiped: "false" },
    { boundary: B1 },
    null,
    undefined,
  ]) {
    assert.equal(pins.setHistory(C1, history as never), false);
  }
  assert.equal(pins.historyOf(C1), undefined);
  assert.equal(storedHistory(storage, U1), undefined);
});

test("pin history: the boundary is set once and a different one is refused", () => {
  const storage = memory();
  const pins = pinned(storage, C1);
  assert.equal(pins.setHistory(C1, { boundary: B1, wiped: false }), true);

  assert.equal(pins.setHistory(C1, { boundary: B2, wiped: false }), false);
  assert.equal(pins.setHistory(C1, { boundary: B2, wiped: true }), false);

  assert.deepEqual(pins.historyOf(C1), { boundary: B1, wiped: false });
  assert.deepEqual(storedHistory(storage, U1), {
    [C1]: { boundary: B1, wiped: false },
  });
  // The same boundary again is accepted and changes nothing
  assert.equal(pins.setHistory(C1, { boundary: B1, wiped: false }), true);
});

test("pin history: wiped only goes from false to true, never back", () => {
  const storage = memory();
  const pins = pinned(storage, C1);
  pins.setHistory(C1, { boundary: B1, wiped: false });

  assert.equal(pins.setHistory(C1, { boundary: B1, wiped: true }), true);
  assert.deepEqual(pins.historyOf(C1), { boundary: B1, wiped: true });

  assert.equal(pins.setHistory(C1, { boundary: B1, wiped: false }), false);
  assert.deepEqual(pins.historyOf(C1), { boundary: B1, wiped: true });
  assert.deepEqual(storedHistory(storage, U1), {
    [C1]: { boundary: B1, wiped: true },
  });
  assert.equal(pins.setHistory(C1, { boundary: B1, wiped: true }), true);

  // A returned history is a copy: mutating it lowers nothing
  pins.historyOf(C1)!.wiped = false;
  pins.historyOf(C1)!.boundary = B2;
  assert.deepEqual(pins.historyOf(C1), { boundary: B1, wiped: true });
  for (const name of ["clearHistory", "removeHistory", "deleteHistory"]) {
    assert.equal(
      (pins as unknown as Record<string, unknown>)[name],
      undefined,
      `ProtectedPinSet must not expose ${name}`,
    );
  }
});

test("pin history: survives a reload and stays one-way in the fresh set", () => {
  const storage = memory();
  const first = pinned(storage, C1, C2);
  first.setHistory(C1, { boundary: B1, wiped: true });
  first.setHistory(C2, { boundary: B2, wiped: false });

  const second = new ProtectedPinSet(storage);
  second.loadFor(U1);
  assert.equal(second.loadFailed, false);
  assert.deepEqual(second.historyOf(C1), { boundary: B1, wiped: true });
  assert.deepEqual(second.historyOf(C2), { boundary: B2, wiped: false });

  assert.equal(second.setHistory(C1, { boundary: B1, wiped: false }), false);
  assert.equal(second.setHistory(C2, { boundary: B1, wiped: false }), false);
  assert.deepEqual(second.historyOf(C1), { boundary: B1, wiped: true });
  assert.deepEqual(second.historyOf(C2), { boundary: B2, wiped: false });
});

test("pin history: an old store with only the id list still parses, with no history", () => {
  const storage = memory({ [protectedPinsKey(U1)]: JSON.stringify([C1, C2]) });
  const pins = new ProtectedPinSet(storage);
  pins.loadFor(U1);

  assert.equal(pins.loadFailed, false);
  assert.deepEqual(pins.all().sort(), [C1, C2].sort());
  assert.equal(pins.historyOf(C1), undefined);
  assert.equal(storage.data.size, 1, "loading writes no history key");
});

test("pin history: a corrupt history store loads as empty and sets loadFailed, the pins still load", () => {
  for (const raw of ["{not json", "[]", `["${C1}"]`, "42", "null", '"x"']) {
    const storage = memory({
      [protectedPinsKey(U1)]: JSON.stringify([C1]),
      [protectedHistoryKey(U1)]: raw,
    });
    const pins = new ProtectedPinSet(storage);
    pins.loadFor(U1);

    assert.equal(pins.loadFailed, true, `loadFailed for ${raw}`);
    assert.equal(pins.has(C1), true);
    assert.equal(pins.historyOf(C1), undefined);
    assert.deepEqual(parseProtectedHistory(raw), {
      entries: [],
      corrupt: true,
    });

    assert.equal(pins.setHistory(C1, { boundary: B1, wiped: false }), true);
    assert.deepEqual(storedHistory(storage, U1), {
      [C1]: { boundary: B1, wiped: false },
    });
  }
});

test("pin history: a partly corrupt store keeps the readable entries and flags loadFailed", () => {
  const storage = memory({
    [protectedPinsKey(U1)]: JSON.stringify([C1, C2, C3]),
    [protectedHistoryKey(U1)]: JSON.stringify({
      [C1]: { boundary: B1, wiped: true },
      [C2]: { boundary: "not a ulid", wiped: false },
      [C3]: { boundary: B2, wiped: 1 },
    }),
  });
  const pins = new ProtectedPinSet(storage);
  pins.loadFor(U1);

  assert.equal(pins.loadFailed, true);
  assert.deepEqual(pins.historyOf(C1), { boundary: B1, wiped: true });
  assert.equal(pins.historyOf(C2), undefined);
  assert.equal(pins.historyOf(C3), undefined);
});

test("pin history: a stored entry for an id that is not pinned is not loaded", () => {
  const storage = memory({
    [protectedPinsKey(U1)]: JSON.stringify([C1]),
    [protectedHistoryKey(U1)]: JSON.stringify({
      [C2]: { boundary: B1, wiped: false },
    }),
  });
  const pins = new ProtectedPinSet(storage);
  pins.loadFor(U1);

  assert.equal(pins.historyOf(C2), undefined);
  assert.equal(pins.has(C2), false);
});

test("pin history: a change of user keeps the history and writes per user", () => {
  const storage = memory();
  const pins = pinned(storage, C1);
  pins.setHistory(C1, { boundary: B1, wiped: false });

  pins.loadFor(U2);
  assert.deepEqual(pins.historyOf(C1), { boundary: B1, wiped: false });
  assert.equal(storedHistory(storage, U2), undefined, "a load copies nothing");
  assert.equal(pins.setHistory(C1, { boundary: B2, wiped: true }), false);
  assert.equal(pins.setHistory(C1, { boundary: B1, wiped: true }), true);

  assert.deepEqual(storedHistory(storage, U1), {
    [C1]: { boundary: B1, wiped: false },
  });
  assert.deepEqual(storedHistory(storage, U2), {
    [C1]: { boundary: B1, wiped: true },
  });

  // The same value again, now this user's own, writes nothing more
  const before = new Map(storage.data);
  assert.equal(pins.setHistory(C1, { boundary: B1, wiped: true }), true);
  assert.deepEqual(storage.data, before);
});

test("pin history: a value another user stored is written for this user on its first set", () => {
  const storage = memory();
  const first = pinned(storage, C1, C2);
  first.setHistory(C1, { boundary: B1, wiped: false });
  first.setHistory(C2, { boundary: B2, wiped: false });

  const pins = new ProtectedPinSet(storage);
  pins.loadFor(U2);
  assert.equal(pins.setHistory(C1, { boundary: B1, wiped: false }), true);
  assert.deepEqual(
    storedHistory(storage, U2),
    { [C1]: { boundary: B1, wiped: false } },
    "only the channel this user set",
  );
});

test("pin history: a history that could not be stored survives a change of user", () => {
  const data = new Map<string, string>();
  const full = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem(): void {
      throw new Error("QuotaExceededError");
    },
    get length() {
      return data.size;
    },
    key: (index: number) => [...data.keys()][index] ?? null,
  };
  const pins = new ProtectedPinSet(full);
  pins.loadFor(U1);
  pins.add(C1);
  assert.equal(pins.setHistory(C1, { boundary: B1, wiped: true }), true);

  pins.loadFor(U2);
  assert.deepEqual(pins.historyOf(C1), { boundary: B1, wiped: true });
  assert.equal(pins.setHistory(C1, { boundary: B2, wiped: false }), false);
  assert.equal(pins.setHistory(C1, { boundary: B1, wiped: false }), false);
});

test("pin history: a boundary another tab stored first wins, and its wiped is taken", () => {
  const storage = memory();
  const pins = pinned(storage, C1, C2);

  // Another tab stores the history of C1 and wipes C2 meanwhile
  pins.setHistory(C2, { boundary: B2, wiped: false });
  storage.setItem(
    protectedHistoryKey(U1),
    JSON.stringify({
      [C1]: { boundary: B1, wiped: false },
      [C2]: { boundary: B2, wiped: true },
    }),
  );

  assert.equal(pins.setHistory(C1, { boundary: B2, wiped: false }), false);
  assert.deepEqual(pins.historyOf(C1), { boundary: B1, wiped: false });
  assert.equal(pins.setHistory(C2, { boundary: B2, wiped: false }), false);
  assert.deepEqual(pins.historyOf(C2), { boundary: B2, wiped: true });
});

test("pin history: a store that throws keeps the history in memory, still one-way", () => {
  const throwing = {
    getItem(): string | null {
      throw new Error("SecurityError");
    },
    setItem(): void {
      throw new Error("QuotaExceededError");
    },
  };
  const pins = new ProtectedPinSet(throwing);
  pins.loadFor(U1);
  pins.add(C1);

  assert.doesNotThrow(() => pins.setHistory(C1, { boundary: B1, wiped: true }));
  assert.deepEqual(pins.historyOf(C1), { boundary: B1, wiped: true });
  assert.equal(pins.setHistory(C1, { boundary: B2, wiped: true }), false);
  assert.equal(pins.setHistory(C1, { boundary: B1, wiped: false }), false);
});
