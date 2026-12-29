/**
 * Once this device has seen a server as Protected, nothing readable is sent
 * to it or taken from it, whatever the server says later.
 *
 * - Every way a server object arrives (Ready, ServerCreate, ServerUpdate,
 *   fetch, create, invite and discovery join, an edit's answer) lists it; an
 *   explicit `protected_mode: false`, a missing field, a relabelled channel,
 *   a leave, and a Ready naming another account take nothing back.
 * - Every write that carries readable content is refused before its request,
 *   there and, while the native list isn't read, in every server.
 * - Rows, calendar events, captions, drawing and watch-together that arrive
 *   readable are neither stored nor announced.
 * - Ordinary servers and private chats work as before.
 *
 * "Control:" lines name the change to the source that makes a case fail.
 *
 * Run from the package root:
 *
 *   node --test --conditions=browser test/protectedServers.test.ts
 *
 * To run the same cases against another `src/` tree, set `STOATJS_SRC`
 * (see loadSrc.ts).
 */
import { createEffect, createRoot } from "solid-js";

import assert from "node:assert/strict";
import { test } from "node:test";

import { loadSrc } from "./loadSrc.ts";

type ClientModule = typeof import("../src/Client.ts");
type EventsModule = typeof import("../src/events/v1.ts");
type InteractionModule = typeof import("../src/classes/Interaction.ts");
type InviteModule = typeof import("../src/classes/PublicInvite.ts");
type DiscoverModule = typeof import("../src/classes/DiscoverableServer.ts");
type StoatClient = InstanceType<ClientModule["Client"]>;

const { Client } = await loadSrc<ClientModule>("Client.ts");
const { handleEvent } = await loadSrc<EventsModule>("events/v1.ts");
const { respondToInteraction } = await loadSrc<InteractionModule>(
  "classes/Interaction.ts",
);
const { PublicChannelInvite } = await loadSrc<InviteModule>(
  "classes/PublicInvite.ts",
);
const { DiscoverableServer } = await loadSrc<DiscoverModule>(
  "classes/DiscoverableServer.ts",
);

const { ConnectionState } = await loadSrc<
  typeof import("../src/events/EventClient.ts")
>("events/EventClient.ts");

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

const ME = "01K6S000000000000000000001";
const OTHER = "01K6S000000000000000000002";
/** The Protected server, and an ordinary one */
const PS = "01K6S000000000000000000011";
const OS = "01K6S000000000000000000012";
/** In PS: called ordinary, protected, voice, a thread */
const TEXT = "01K6S000000000000000000021";
const PROT = "01K6S000000000000000000022";
const VOICE = "01K6S000000000000000000023";
const THREAD = "01K6S000000000000000000024";
/** In OS */
const O_TEXT = "01K6S000000000000000000031";
const O_THREAD = "01K6S000000000000000000032";
const DM = "01K6S000000000000000000041";
const GROUP = "01K6S000000000000000000042";
const UNKNOWN = "01K6S000000000000000000051";
const MSG = "01K6S000000000000000000061";
const MSG2 = "01K6S000000000000000000062";
const EVENT = "01K6S000000000000000000071";

const FORGED = "forged server text";
const PINNED = "protected-server";
const CHECKING = "server-checking";
const PINS_KEY = `protected-server-pins:${ME}`;

type Json = Record<string, unknown>;
type Call = { method: string; path: string; body: unknown; headers: Json };

function memory(seed: Record<string, string> = {}) {
  const data = new Map(Object.entries(seed));
  return {
    data,
    refuses: false,
    getItem: (key: string) => data.get(key) ?? null,
    setItem(key: string, value: string) {
      if (this.refuses) throw new Error("QuotaExceededError");
      data.set(key, value);
    },
    get length() {
      return data.size;
    },
    key: (index: number) => [...data.keys()][index] ?? null,
  };
}

const server = (id: string, extra: Json = {}): Json => ({
  _id: id,
  owner: OTHER,
  name: `name-${id}`,
  channels: [],
  roles: {},
  default_permissions: 0,
  ...extra,
});

const text = (id: string, of: string, extra: Json = {}): Json => ({
  _id: id,
  channel_type: "TextChannel",
  server: of,
  name: `name-${id}`,
  ...extra,
});

const thread = (id: string, of: string, parent: string): Json => ({
  _id: id,
  channel_type: "Thread",
  server: of,
  parent_channel: parent,
  name: "thread",
  creator: OTHER,
});

const row = (id: string, channel: string, extra: Json = {}): Json => ({
  _id: id,
  channel,
  author: OTHER,
  content: FORGED,
  ...extra,
});

const ENCRYPTED = {
  v: 1,
  group_id: "g",
  epoch: 3,
  sender_device_id: "d",
  nonce: "n",
  ciphertext: "c",
  sig: "s",
};

const PS_CHANNELS = [
  text(TEXT, PS),
  text(PROT, PS, { protected: true }),
  text(VOICE, PS, { voice: {}, no_text: true }),
  thread(THREAD, PS, TEXT),
];
const PRIVATE = [
  { _id: DM, channel_type: "DirectMessage", recipients: [ME, OTHER] },
  { _id: GROUP, channel_type: "Group", recipients: [ME, OTHER], owner: ME },
];
const O_CHANNELS = [text(O_TEXT, OS), thread(O_THREAD, OS, O_TEXT)];

function ready(servers: Json[], channels: Json[], self = ME): Json {
  return {
    type: "Ready",
    users: [
      {
        _id: self,
        username: "me",
        discriminator: "0001",
        relationship: "User",
        online: true,
      },
    ],
    servers,
    channels,
    members: [],
    emojis: [],
  };
}

const READY = ready(
  [server(PS, { protected_mode: true }), server(OS)],
  [...PS_CHANNELS, ...O_CHANNELS, ...PRIVATE],
);

type Store = ReturnType<typeof memory>;

/** Enough of a message, a webhook and an event for a write's answer. */
const ANSWER = { ...row(MSG2, GROUP), id: "answer" };

function setup(storage: Store = memory(), answer: unknown = ANSWER) {
  const calls: Call[] = [];
  const state = { answer };
  const request = (input: unknown, init: RequestInit = {}) => {
    const from = input as Request;
    const url = typeof input === "string" ? input : String(from.url ?? input);
    calls.push({
      method: init.method ?? from.method ?? "GET",
      path: url.replace(/^https?:\/\/[^/]+/, ""),
      body: typeof init.body === "string" ? JSON.parse(init.body) : init.body,
      headers: { ...(init.headers as Json) },
    });
    return Promise.resolve(
      new Response(JSON.stringify(state.answer), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  globalThis.fetch = request as never;
  (globalThis as { localStorage?: unknown }).localStorage = storage;

  const client = new Client(
    { autoReconnect: false, syncUnreads: false, baseURL: "http://api.test" },
    CONFIG as never,
  );
  const localRows = new Set<string>();
  client.e2ee = {
    isEncryptedMessage: (id: string) => localRows.has(id),
    handleDirectMessageSend: () => Promise.resolve(null),
    handleGroupMessageSend: () => Promise.resolve(null),
    fetchLocalHistory: () => Promise.resolve(null),
  } as never;

  const emitted: [string, ...unknown[]][] = [];
  const emit = client.emit.bind(client) as (
    name: string,
    ...args: unknown[]
  ) => unknown;
  (client as unknown as { emit: typeof emit }).emit = (name, ...args) => {
    emitted.push([name, ...args]);
    return emit(name, ...args);
  };

  return {
    client,
    calls,
    state,
    storage,
    localRows,
    emitted,
    names: () => emitted.map(([name]) => name),
    channel: (id: string) => client.channels.get(id)!,
    /** What a new connection announces before anything arrives on it */
    reconnect: () =>
      void client.events.emit("state", ConnectionState.Connecting),
    fire: (event: Json) =>
      handleEvent(client, event as never, (() => {}) as never),
  };
}

type Harness = ReturnType<typeof setup>;

/** The reason a write was refused with, `null` when it went out. */
async function refusal(write: () => unknown): Promise<string | null> {
  try {
    await write();
    return null;
  } catch (error) {
    const { name, reason } = error as { name?: string; reason?: string };
    if (name === "EncryptedOnlyBlockedError") return reason!;
    throw error;
  }
}

// --- What lists a server ---------------------------------------------------

test("every way a server object arrives lists the server", async () => {
  // Control: `ServerCollection.getOrCreate` without
  // `applyServerProtectedMode` -> Ready, fetch, create and the joins fail
  const on = server(PS, { protected_mode: true });
  const joined = { type: "Server", server: on, channels: PS_CHANNELS };
  const ways: Record<string, (h: Harness) => unknown> = {
    Ready: (h) => h.fire(ready([on], [])),
    ServerCreate: (h) =>
      h.fire({ type: "ServerCreate", id: PS, server: on, channels: [] }),
    "ServerUpdate, cached": async (h) => {
      await h.fire(ready([server(PS)], []));
      assert.equal(h.client.protectedServers.has(PS), false);
      await h.fire({
        type: "ServerUpdate",
        id: PS,
        data: { protected_mode: true },
        clear: [],
      });
    },
    "ServerUpdate, not cached": (h) =>
      h.fire({
        type: "ServerUpdate",
        id: PS,
        data: { protected_mode: true },
        clear: [],
      }),
    fetch: (h) => {
      h.state.answer = { ...on, channels: PS_CHANNELS };
      return h.client.servers.fetch(PS);
    },
    create: (h) => {
      h.state.answer = { server: on, channels: PS_CHANNELS };
      return h.client.servers.createServer({
        name: "n",
        protected_mode: true,
      });
    },
    "invite join": (h) => {
      h.state.answer = joined;
      const invite = PublicChannelInvite.from(h.client, {
        type: "Server",
        code: "abc",
        server_id: PS,
      } as never);
      return (invite as unknown as { join(): unknown }).join();
    },
    "discovery join": (h) => {
      h.state.answer = joined;
      return new DiscoverableServer(h.client, { _id: PS } as never).join();
    },
    "an edit's answer": async (h) => {
      await h.fire(ready([server(PS)], []));
      h.state.answer = on;
      await h.client.servers.get(PS)!.edit({ name: "x" });
    },
  };

  for (const [way, run] of Object.entries(ways)) {
    const h = setup();
    if (way !== "Ready") await h.fire(ready([], []));
    await run(h);
    assert.equal(h.client.protectedServers.has(PS), true, way);
    assert.equal(h.client.serverRefusesPlaintext(PS), true, way);
    if (!way.endsWith("not cached")) {
      assert.equal(h.client.servers.get(PS)!.protectedMode, true, way);
    }
    assert.deepEqual(
      JSON.parse(h.storage.data.get(PINS_KEY) ?? "[]"),
      [PS],
      way,
    );
  }
});

test("only a literal true lists a server", async () => {
  // Control: `value === true` as `!!value` in applyServerProtectedMode
  for (const value of [undefined, false, null, 1, "true"]) {
    const h = setup();
    await h.fire(ready([server(PS, { protected_mode: value })], []));
    assert.equal(h.client.protectedServers.has(PS), false, String(value));
    assert.equal(h.client.servers.get(PS)!.protectedMode, false);
  }
});

test("an explicit false, a full object without the flag, and a leave take nothing back", async () => {
  // Control: `Server.protectedMode` answers `wireProtectedMode` alone
  const h = setup();
  await h.fire(READY);
  const it = h.client.servers.get(PS)!;
  assert.deepEqual([it.protectedMode, it.wireProtectedMode], [true, true]);

  await h.fire({
    type: "ServerUpdate",
    id: PS,
    data: { name: "x" },
    clear: [],
  });
  assert.equal(it.wireProtectedMode, true, "a rename says nothing");

  await h.fire({
    type: "ServerUpdate",
    id: PS,
    data: { protected_mode: false },
    clear: [],
  });
  assert.deepEqual([it.protectedMode, it.wireProtectedMode], [true, false]);

  await h.fire(ready([server(PS)], PS_CHANNELS));
  assert.equal(it.protectedMode, true);

  h.state.answer = server(PS);
  await it.edit({ name: "y" });
  await it.setRoleOrdering([]);
  assert.equal(it.protectedMode, true);

  await h.fire({ type: "ServerDelete", id: PS });
  assert.equal(h.client.servers.has(PS), false);
  await h.fire({
    type: "ServerCreate",
    id: PS,
    server: server(PS),
    channels: [text(TEXT, PS)],
  });
  assert.equal(h.client.servers.get(PS)!.protectedMode, true);
  assert.equal(h.channel(TEXT).refusesPlaintext, true);
});

test("a reload, and a Ready that names another account, change nothing", async () => {
  // Control: `#readDevice` reading only the signed-in account's two keys ->
  // the second page doesn't know the server
  const h = setup();
  await h.fire(READY);
  await h.fire(ready([server(PS)], PS_CHANNELS, OTHER));
  assert.equal(h.client.protectedServers.has(PS), true);
  assert.equal(h.channel(TEXT).refusesPlaintext, true);

  // The next page over the same storage, signed in as someone else, with a
  // server that calls everything ordinary
  const again = setup(h.storage);
  await again.fire(ready([server(PS)], PS_CHANNELS, OTHER));
  assert.equal(again.client.servers.get(PS)!.protectedMode, true);
  assert.equal(again.channel(TEXT).refusesPlaintext, true);
  assert.equal(
    await refusal(() => again.channel(TEXT).sendMessage("hi")),
    PINNED,
  );
  assert.deepEqual(again.calls, []);
});

test("a storage that refuses writes is reported and the server stays listed", async () => {
  // Control: `loadFor` emptying `#ids` for another user -> forgotten
  const storage = memory();
  storage.refuses = true;
  const h = setup(storage);
  await h.fire(READY);
  assert.equal(h.client.protectedServers.storeFailed, true);
  assert.equal(h.channel(TEXT).refusesPlaintext, true);
  await h.fire(ready([server(PS)], PS_CHANNELS, OTHER));
  assert.equal(h.channel(TEXT).refusesPlaintext, true);
});

// --- Which channels it covers -------------------------------------------------

test("channel predicates: text, voice, thread, protected, ordinary, private", async () => {
  // Control: `refusesPlaintext` without the protected exception -> PROT true;
  // `isInPinnedServer` true for a DM -> the last lines
  const h = setup();
  await h.fire(READY);
  const of = (id: string) => [
    h.channel(id).inPinnedServer,
    h.channel(id).refusesPlaintext,
    h.client.isProtectedChannel(id),
  ];
  assert.deepEqual(of(TEXT), [true, true, false]);
  assert.deepEqual(of(VOICE), [true, true, false]);
  assert.deepEqual(of(THREAD), [true, true, false]);
  assert.deepEqual(of(PROT), [true, false, true]);
  assert.deepEqual(of(O_TEXT), [false, false, false]);
  assert.deepEqual(of(O_THREAD), [false, false, false]);
  assert.deepEqual(of(DM), [false, false, false]);
  assert.deepEqual(of(GROUP), [false, false, false]);

  assert.equal(h.channel(VOICE).noText, true);
  assert.equal(h.channel(TEXT).noText, false);
});

test("a channel the server relabels or moves stays in the Protected server", async () => {
  // Control: `#serversOf` without `pins.serverOf(...)` -> every relabelled
  // channel is free
  const h = setup();
  await h.fire(READY);
  const relabelled: [string, Json[]][] = [
    ["another server", [text(TEXT, OS)]],
    [
      "a direct message",
      [{ _id: TEXT, channel_type: "DirectMessage", recipients: [ME, OTHER] }],
    ],
    [
      "a group",
      [{ _id: TEXT, channel_type: "Group", recipients: [ME], owner: ME }],
    ],
    ["a thread elsewhere", [text(O_TEXT, OS), thread(TEXT, OS, O_TEXT)]],
  ];
  for (const [as, channels] of relabelled) {
    const next = setup(h.storage);
    await next.fire(ready([server(PS), server(OS)], channels));
    assert.equal(next.channel(TEXT).refusesPlaintext, true, as);
    assert.equal(
      await refusal(() => next.channel(TEXT).sendMessage("hi")),
      PINNED,
      as,
    );
    assert.deepEqual(next.calls, [], as);
  }

  // And within the session, by an update
  await h.fire({
    type: "ChannelUpdate",
    id: TEXT,
    data: { server: OS, channel_type: "Group" },
    clear: [],
  });
  assert.equal(h.channel(TEXT).serverId, OS);
  assert.equal(h.channel(TEXT).refusesPlaintext, true);
});

test("a channel relabelled as a private chat never reaches the encryption adapter", async () => {
  // Control: sendMessage without `#assertNoPinnedServer` -> the adapter is
  // asked, and could send to whoever the server names as its people
  const first = setup();
  await first.fire(READY);
  for (const as of [
    { channel_type: "DirectMessage", recipients: [ME, OTHER] },
    { channel_type: "Group", recipients: [ME, OTHER], owner: ME },
  ]) {
    const h = setup(first.storage);
    const asked: string[] = [];
    h.client.e2ee = {
      isEncryptedMessage: () => false,
      handleDirectMessageSend: () => void asked.push("dm"),
      handleGroupMessageSend: () => void asked.push("group"),
    } as never;
    await h.fire(ready([], [{ _id: TEXT, ...as }]));
    assert.equal(await refusal(() => h.channel(TEXT).sendMessage("x")), PINNED);
    assert.deepEqual(asked, []);
    assert.deepEqual(h.calls, []);
  }
});

test("a thread counts by its parent, and with an unknown parent it is refused", async () => {
  // Control: `#serversOf` without the parent -> the first is free; without
  // `incomplete` -> the second is
  const h = setup();
  const lone = "01K6S000000000000000000025";
  await h.fire(
    ready(
      [server(PS, { protected_mode: true }), server(OS)],
      [
        text(TEXT, PS),
        text(O_TEXT, OS),
        thread(THREAD, OS, TEXT),
        thread(lone, OS, UNKNOWN),
        thread(O_THREAD, OS, O_TEXT),
      ],
    ),
  );
  assert.equal(h.channel(THREAD).refusesPlaintext, true);
  assert.equal(h.channel(lone).refusesPlaintext, true);
  assert.equal(h.channel(O_THREAD).refusesPlaintext, false);

  // With no Protected server at all, a thread like that is as before
  const plain = setup();
  await plain.fire(ready([server(OS)], [thread(lone, OS, UNKNOWN)]));
  assert.equal(plain.channel(lone).refusesPlaintext, false);
});

test("an address with a Protected server and an ordinary channel binds nothing", async () => {
  // Control: `bindChannel` without the `#heldServerOf` check
  const h = setup();
  await h.fire(READY);
  for (const id of [O_TEXT, DM, UNKNOWN]) {
    h.client.protectedServers.bindChannel(id, PS);
    assert.equal(h.client.isInPinnedServer(id), false, id);
  }
  assert.equal(await refusal(() => h.channel(O_TEXT).sendMessage("x")), null);
});

// --- A channel one server lists and another one's object names --------------------

/** Named by objects of OS; PS lists the first two */
const X = "01K6S000000000000000000026";
const XV = "01K6S000000000000000000027";
const XT = "01K6S000000000000000000028";
const FOREIGN = [
  text(X, OS),
  text(XV, OS, { voice: { e2ee_mode: "Open" }, no_text: true }),
  thread(XT, OS, X),
];
const listing = (...channels: string[]) =>
  server(PS, { protected_mode: true, channels });
const idsOf = (channels: { id: string }[]) => channels.map(({ id }) => id);

test("a channel a Protected server lists is never ordinary, whatever server its object names", async () => {
  // Control: `#serversOf` without `...listed` -> X, XV and the thread are
  // free, and the text goes out
  const h = setup();
  await h.fire(
    ready([listing(TEXT, X, XV), server(OS)], [...PS_CHANNELS, ...FOREIGN]),
  );
  for (const id of [X, XV, XT]) {
    assert.equal(h.channel(id).serverId, OS);
    assert.equal(h.channel(id).inPinnedServer, true, id);
    assert.equal(h.channel(id).refusesPlaintext, true, id);
    assert.equal(h.client.pinnedServerOf(id), PS, id);
    // The memory that ties a channel to a server for good takes no list
    assert.equal(h.client.protectedServers.serverOf(id), OS, id);
    for (const [name, write] of Object.entries(CHANNEL_WRITES)) {
      if (name === "follow into" || name === "forward into") continue;
      if (name === "event channel") continue;
      assert.equal(await refusal(() => write(h, id)), PINNED, `${name} ${id}`);
    }
    await h.fire({ type: "Message", ...row(MSG, id) });
    assert.equal(h.client.messages.has(MSG), false, id);
  }
  assert.deepEqual(h.calls, []);

  // A channel no Protected server lists is as before
  await h.fire(READY);
  assert.equal(h.channel(O_TEXT).inPinnedServer, false);
  assert.equal(h.client.pinnedServerOf(O_TEXT), undefined);
  assert.equal(h.client.pinnedServerOf(UNKNOWN), undefined);
  assert.equal(await refusal(() => h.channel(O_TEXT).sendMessage("x")), null);
});

test("a server shows only channels whose objects name it, and offers the others apart", async () => {
  // Control: `Server.channels` without `#owns` -> X is listed, and the
  // default channel; `#owns` always true -> nothing is mislabelled
  const h = setup();
  const LONE = "01K6S000000000000000000029";
  await h.fire(
    ready(
      [
        listing(X, XV, DM, UNKNOWN, TEXT, PROT, VOICE),
        server(OS, { channels: [O_TEXT, X] }),
      ],
      [...FOREIGN, ...PS_CHANNELS, ...O_CHANNELS, ...PRIVATE, text(LONE, PS)],
    ),
  );
  const [ps, os] = [PS, OS].map((id) => h.client.servers.get(id)!);
  assert.deepEqual(idsOf(ps.channels), [TEXT, PROT, VOICE]);
  assert.equal(ps.defaultChannel?.id, TEXT);
  assert.deepEqual(
    ps.orderedChannels.flatMap((category) => idsOf(category.channels)),
    [TEXT, PROT, VOICE],
  );
  assert.deepEqual(idsOf(ps.mislabelledChannels).sort(), [X, XV, DM].sort());
  assert.deepEqual(idsOf(ps.unlistedChannels), [THREAD, LONE]);
  assert.deepEqual(
    ps.unlistedChannels.filter((channel) => !channel.isThread).map((c) => c.id),
    [LONE],
  );

  // The ordinary one: its own channels, and nothing out of place
  assert.deepEqual(idsOf(os.channels), [O_TEXT, X]);
  assert.deepEqual(os.mislabelledChannels, []);
  assert.deepEqual(idsOf(os.unlistedChannels), [XV, XT, O_THREAD]);
});

test("a channel object that later names another server is out of place, not gone", async () => {
  // Control: `mislabelledChannels` by `isListedBy` alone -> the one that is
  // no longer listed is missing from the last line
  const h = setup();
  await h.fire(ready([listing(TEXT), server(OS)], [text(TEXT, PS)]));
  const ps = h.client.servers.get(PS)!;
  assert.deepEqual(idsOf(ps.channels), [TEXT]);
  assert.deepEqual(ps.mislabelledChannels, []);

  await h.fire({
    type: "ChannelUpdate",
    id: TEXT,
    data: { server: OS },
    clear: [],
  });
  assert.deepEqual(ps.channels, []);
  assert.deepEqual(idsOf(ps.mislabelledChannels), [TEXT]);
  assert.equal(h.channel(TEXT).inPinnedServer, true);
  assert.equal(h.client.pinnedServerOf(TEXT), PS);

  // A new page, on which the server lists it no more
  const next = setup(h.storage);
  await next.fire(ready([listing(), server(OS)], [text(TEXT, OS)]));
  assert.deepEqual(idsOf(next.client.servers.get(PS)!.mislabelledChannels), [
    TEXT,
  ]);
});

test("a list that changes later counts, both ways, and takes readable rows along", async () => {
  // Control: ServerUpdate without `noteServerChannels` -> X stays free;
  // `noteServerChannels` without `#dropPlainRows` -> MSG and MSG2 stay
  const h = setup();
  await h.fire(
    ready([listing(TEXT), server(OS)], [text(TEXT, PS), ...FOREIGN]),
  );
  await h.fire({ type: "Message", ...row(MSG, X) });
  await h.fire({ type: "Message", ...row(MSG2, XT) });
  assert.equal(h.client.messages.has(MSG), true);
  const update = (channels: string[]) =>
    h.fire({ type: "ServerUpdate", id: PS, data: { channels }, clear: [] });

  await update([TEXT, X]);
  assert.equal(h.channel(X).inPinnedServer, true);
  assert.equal(h.channel(XT).inPinnedServer, true);
  assert.deepEqual([...h.client.messages.keys()], []);
  assert.deepEqual(idsOf(h.client.servers.get(PS)!.mislabelledChannels), [X]);

  // Taken out again: this session has seen it there
  await update([TEXT]);
  assert.equal(h.channel(X).inPinnedServer, true);
  assert.equal(await refusal(() => h.channel(X).sendMessage("x")), PINNED);
  assert.deepEqual(idsOf(h.client.servers.get(PS)!.mislabelledChannels), [X]);
});

test("a server that turns out Protected counts the channels it already listed", async () => {
  const h = setup();
  await h.fire(
    ready([server(PS, { channels: [X] }), server(OS)], [text(X, OS)]),
  );
  assert.equal(h.channel(X).inPinnedServer, false);
  assert.equal(await refusal(() => h.channel(X).sendMessage("x")), null);
  h.client.protectedServers.add(PS);
  assert.equal(h.channel(X).inPinnedServer, true);
  assert.equal(await refusal(() => h.channel(X).sendMessage("x")), PINNED);
});

test("an edit's answer and an unknown channel bring a list in as well", async () => {
  // Control: `#applyReply` without `noteServerChannels`
  const h = setup();
  await h.fire(ready([listing(), server(OS)], [text(X, OS)]));
  h.state.answer = listing(X, UNKNOWN);
  await h.client.servers.get(PS)!.edit({ name: "y" });
  assert.equal(h.channel(X).inPinnedServer, true);
  // Listed, and not held here
  assert.equal(h.client.isInPinnedServer(UNKNOWN), true);
  assert.equal(h.client.pinnedServerOf(UNKNOWN), PS);
});

test("an ordinary server's list lends an unknown channel no trust", async () => {
  // Control: `plainWriteRefusal` asking for any server instead of `named`
  const h = setup();
  await h.fire(ready([listing(), server(OS, { channels: [UNKNOWN] })], []));
  assert.equal(await refusal(() => forwardable(h).forwardTo(UNKNOWN)), PINNED);
});

test("after a reconnect a Protected server's list is the new one", async () => {
  // Control: Ready without taking the list of a known server -> the channel
  // made meanwhile looks hidden
  const h = setup();
  await h.fire(ready([listing(TEXT)], [text(TEXT, PS)]));
  const ps = h.client.servers.get(PS)!;
  await h.fire(ready([listing(TEXT, X)], [text(TEXT, PS), text(X, PS)]));
  assert.deepEqual(idsOf(ps.channels), [TEXT, X]);
  assert.deepEqual(ps.unlistedChannels, []);
  assert.deepEqual(ps.mislabelledChannels, []);

  // One that is listed as Protected only afterwards: the new list counts
  // (control: `getOrCreate` noting only the list of a new server)
  const late = setup();
  await late.fire(ready([server(PS), server(OS)], [text(X, OS)]));
  await late.fire(ready([server(PS, { channels: [X] })], []));
  assert.equal(late.channel(X).inPinnedServer, false);
  late.client.protectedServers.add(PS);
  assert.equal(late.channel(X).inPinnedServer, true);
});

test("a channel deleted while away goes, with its threads, and is not forgotten", async () => {
  // Control: Ready without `dropMissingChannels` -> the channel stays and
  // looks hidden; without its threads -> POST does; dropping what the Ready
  // still has -> the last lines of the first part
  const [GONE, POST, KEPT] = [X, XV, XT];
  const first = [
    ...PS_CHANNELS,
    text(GONE, PS, { protected: true }),
    thread(POST, PS, GONE),
    thread(KEPT, PS, GONE),
    ...PRIVATE,
  ];
  const h = setup();
  await h.fire(ready([listing(TEXT, PROT, VOICE, GONE)], first));
  await h.fire({
    type: "Message",
    ...row(MSG, GONE, { encrypted: ENCRYPTED }),
  });
  await h.fire({ type: "ChannelStartTyping", id: GONE, user: OTHER });
  const ps = h.client.servers.get(PS)!;
  const page = h.channel(GONE);
  h.emitted.length = 0;

  // GONE was deleted; KEPT is still there; nobody says anything of THREAD
  await h.fire(
    ready(
      [listing(TEXT, PROT, VOICE)],
      [...PS_CHANNELS.slice(0, 3), thread(KEPT, PS, GONE), ...PRIVATE],
    ),
  );
  assert.equal(h.client.channels.has(GONE), false);
  assert.equal(h.client.channels.has(POST), false);
  const left = [TEXT, PROT, VOICE, KEPT, THREAD, DM, GROUP];
  for (const id of left) assert.equal(h.client.channels.has(id), true, id);
  assert.deepEqual(idsOf(ps.unlistedChannels), [THREAD, KEPT]);
  assert.deepEqual(ps.mislabelledChannels, []);
  const said = h.emitted.filter(([name]) => name === "channelDelete");
  assert.deepEqual(
    said.map(([, channel]) => (channel as { id: string }).id),
    [GONE, POST],
  );
  assert.deepEqual(page._typingTimers, {});

  // What this device holds of it is all there
  assert.equal(h.client.protectedServers.serverOf(GONE), PS);
  assert.equal(h.client.protectedPins.has(GONE), true);
  assert.equal(h.client.messages.has(MSG), true);
  const answer = (to: Harness, channelId: string) =>
    refusal(() =>
      respondToInteraction(to.client, "i", "t", "x", { channelId }),
    );
  assert.equal(await answer(h, GONE), PINNED);
  assert.equal(await answer(h, POST), PINNED);
  // Also for a page that still shows it
  assert.equal(page.inPinnedServer, true);
  assert.equal(h.client.isProtectedChannel(GONE), true);
  await assert.rejects(page.sendMessage("x"), {
    name: "ProtectedChannelUnavailable",
  });

  // It comes back as something else, in this session and after a restart
  for (const as of [
    text(GONE, OS),
    { _id: GONE, channel_type: "Group", recipients: [ME, OTHER], owner: ME },
  ]) {
    for (const to of [h, setup(h.storage)]) {
      to.client.channels.delete(GONE);
      await to.fire(ready([listing(TEXT), server(OS)], [as]));
      const back = to.channel(GONE);
      assert.equal(back.inPinnedServer, true);
      assert.equal(to.client.isProtectedChannel(GONE), true);
      assert.deepEqual(idsOf(to.client.servers.get(PS)!.mislabelledChannels), [
        GONE,
      ]);
      assert.equal(await answer(to, GONE), PINNED);
      await assert.rejects(back.sendMessage("x"));
    }
  }
  assert.deepEqual(h.calls, []);
});

test("a channel closed to this user while away goes too, and has its place when it is opened again", async () => {
  // Control: a listed channel kept -> it stays held; the list left as the
  // deletion made it -> opened again, it is missing from `channels`
  const h = setup();
  const [a, b, c] = [text(PROT, PS, { protected: true }), text(X, PS), VOICE];
  await h.fire(ready([listing(PROT, X, VOICE)], [a, b, text(c, PS)]));
  const ps = h.client.servers.get(PS)!;
  h.reconnect();
  h.emitted.length = 0;
  await h.fire(ready([listing(PROT, X, VOICE)], [b]));
  assert.deepEqual(idsOf(ps.channels), [X]);
  assert.deepEqual(ps.unlistedChannels, []);
  assert.deepEqual(ps.mislabelledChannels, []);
  assert.deepEqual([...ps.channelIds], [PROT, X, VOICE]);
  assert.equal(h.names().filter((name) => name === "channelDelete").length, 2);

  // Known all the same, and still nothing readable goes there
  assert.equal(h.client.protectedServers.serverOf(PROT), PS);
  assert.equal(h.client.isProtectedChannel(PROT), true);
  const into = () =>
    respondToInteraction(h.client, "i", "t", "x", { channelId: PROT });
  assert.equal(await refusal(into), PINNED);
  assert.deepEqual(h.calls, []);

  // Opened to this user right after that Ready was made
  await h.fire({ type: "ChannelCreate", ...a });
  assert.deepEqual(idsOf(ps.channels), [PROT, X]);
  assert.deepEqual(ps.unlistedChannels, []);
});

test("a channel stored while the connection is made outlasts a Ready too old to have it", async () => {
  // Control: `dropMissingChannels` without `#freshChannels` -> both are gone;
  // the set not emptied when a connection begins -> they never go
  const h = setup();
  const rename = (name: string) =>
    h.fire({ type: "ChannelUpdate", id: X, data: { name }, clear: [] });
  await h.fire(ready([listing(TEXT, X)], [text(TEXT, PS), text(X, PS)]));
  h.reconnect();
  // Made here, answered before the Ready that was put together earlier
  h.state.answer = text(PROT, PS, { protected: true });
  await h.client.servers.get(PS)!.createProtectedChannel({} as never);
  await rename("y");
  const old = ready([listing(TEXT, X)], [text(TEXT, PS)]);
  await h.fire(old);
  assert.equal(h.client.channels.has(PROT), true);
  assert.equal(h.client.channels.has(X), true);

  // The next connection's Ready would have them
  await rename("z");
  h.reconnect();
  await h.fire(old);
  assert.equal(h.client.channels.has(PROT), false);
  assert.equal(h.client.channels.has(X), false);
});

test("a Ready takes away no channel that something else speaks for", async () => {
  // Control: `dropMissingChannels` without the check of other servers -> X is
  // gone, and with it the sign that the servers disagree; without the pin
  // check -> O_TEXT is; an empty Ready counted -> the last lines
  const other = "01K6S000000000000000000013";
  const h = setup();
  const servers = (...channels: string[]) => [
    server(PS, { protected_mode: true, channels: [TEXT] }),
    server(other, { protected_mode: true, channels }),
    server(OS),
  ];
  await h.fire(
    ready(servers(X), [
      text(TEXT, PS),
      text(X, PS),
      text(XV, other),
      ...O_CHANNELS,
      ...PRIVATE,
    ]),
  );
  // Moved to PS by an update: this device knows it as the other one's
  await h.fire({
    type: "ChannelUpdate",
    id: XV,
    data: { server: PS },
    clear: [],
  });
  h.reconnect();
  await h.fire(ready(servers(), [text(TEXT, PS)]));
  for (const id of [TEXT, X, XV, O_TEXT, O_THREAD, DM, GROUP]) {
    assert.equal(h.client.channels.has(id), true, id);
  }

  // A Ready without channels, with none at all, or without a server's list
  // says nothing: something failed there
  const quiet = setup();
  const both = [text(TEXT, PS), text(X, PS)];
  await quiet.fire(ready([listing(TEXT, X)], both));
  const { channels: _, ...bare } = ready([listing()], []);
  const { servers: __, ...serverless } = ready([], PRIVATE);
  const said = [
    bare,
    serverless,
    ready([listing()], []),
    ready([listing(TEXT, X)], []),
    ready([server(PS, { channels: undefined })], PRIVATE),
    ready([], PRIVATE),
  ];
  for (const [at, event] of said.entries()) {
    quiet.reconnect();
    await quiet.fire(event);
    for (const id of [TEXT, X]) {
      assert.equal(quiet.client.channels.has(id), true, `${at} ${id}`);
    }
  }
});

test("a page open on a channel that a Ready drops sees it go and doesn't throw", (t) =>
  createRoot(async (dispose) => {
    // Control: the drop without `channels.delete` -> the page never hears;
    // `typing` reading a set that is gone -> it throws
    t.after(dispose);
    const h = setup();
    await h.fire(ready([listing(TEXT, X)], [text(TEXT, PS), text(X, PS)]));
    const page = h.channel(X);
    const seen: unknown[] = [];
    createEffect(() => seen.push(h.client.channels.get(X)?.name));
    // Whatever a page reads of the channel object it still has
    const threw: string[] = [];
    const getters = Object.entries(
      Object.getOwnPropertyDescriptors(Object.getPrototypeOf(page)),
    ).filter(([, { get }]) => get);
    assert.ok(getters.length > 40);
    for (const [name, { get }] of getters) {
      createEffect(() => {
        try {
          get!.call(page);
        } catch (error) {
          threw.push(`${name}: ${String(error)}`);
        }
      });
    }
    await h.fire(ready([listing(TEXT)], [text(TEXT, PS)]));
    assert.deepEqual(threw, []);
    assert.deepEqual(seen, [`name-${X}`, undefined]);
    assert.deepEqual(idsOf(h.client.servers.get(PS)!.channels), [TEXT]);
  }));

test("a channel whose object names no server counts while a Protected one is held", async () => {
  // Control: `#serversOf` with `incomplete` for a thread only -> X is free
  const nameless = { _id: X, channel_type: "TextChannel", name: "n" };
  const h = setup();
  await h.fire(ready([listing(TEXT), server(OS)], [nameless]));
  assert.equal(h.channel(X).inPinnedServer, true);
  assert.equal(h.channel(X).refusesPlaintext, true);
  // Which server it would be, nobody says
  assert.equal(h.client.pinnedServerOf(X), undefined);
  assert.equal(await refusal(() => h.channel(X).sendMessage("x")), PINNED);
  await h.fire({ type: "Message", ...row(MSG, X) });
  assert.equal(h.client.messages.has(MSG), false);
  assert.deepEqual(h.calls, []);

  // An ordinary server that lists it doesn't change that
  await h.fire({
    type: "ServerUpdate",
    id: OS,
    data: { channels: [X] },
    clear: [],
  });
  assert.equal(h.channel(X).inPinnedServer, true);

  // Without any Protected server it is as before
  const plain = setup();
  await plain.fire(ready([server(OS)], [nameless]));
  assert.equal(plain.channel(X).inPinnedServer, false);
  assert.equal(await refusal(() => plain.channel(X).sendMessage("x")), null);
});

test("a fetched server lists the channels it came with", async () => {
  // Control: `fetch` storing the answer's channel objects as the list
  const h = setup();
  await h.fire(ready([], []));
  h.state.answer = {
    ...listing(),
    channels: [...PS_CHANNELS.slice(0, 3), text(X, OS)],
  };
  const ps = await h.client.servers.fetch(PS);
  assert.deepEqual(idsOf(ps.channels), [TEXT, PROT, VOICE]);
  assert.deepEqual(idsOf(ps.mislabelledChannels), [X]);
  assert.deepEqual(ps.unlistedChannels, []);
});

test("the lookups follow a list and an object as they change", (t) =>
  createRoot(async (dispose) => {
    // Control: `#listedIn` as a plain Map -> the second line never comes
    t.after(dispose);
    const h = setup();
    await h.fire(
      ready([listing(TEXT), server(OS)], [text(TEXT, PS), text(X, OS)]),
    );
    const ps = h.client.servers.get(PS)!;
    const seen: Record<string, unknown[]> = {
      pinned: [],
      wrong: [],
      shown: [],
    };
    createEffect(() => seen.pinned.push(h.channel(X).inPinnedServer));
    createEffect(() => seen.wrong.push(ps.mislabelledChannels.length));
    createEffect(() => seen.shown.push(ps.channels.length));
    const last = () => Object.values(seen).map((values) => values.at(-1));
    assert.deepEqual(last(), [false, 0, 1]);

    await h.fire({
      type: "ServerUpdate",
      id: PS,
      data: { channels: [TEXT, X] },
      clear: [],
    });
    assert.deepEqual(last(), [true, 1, 1]);
    await h.fire({
      type: "ChannelUpdate",
      id: TEXT,
      data: { server: OS },
      clear: [],
    });
    assert.deepEqual(last(), [true, 2, 0]);
  }));

test("a bot's channel of which only the id is held stays in its server's list", async () => {
  // Control: `#owns` without the partial case
  const h = setup();
  h.client.options.partials = true;
  await h.fire(ready([server(OS, { channels: [UNKNOWN] })], []));
  h.client.channels.getOrPartial(UNKNOWN);
  assert.deepEqual(idsOf(h.client.servers.get(OS)!.channels), [UNKNOWN]);
});

// --- Writes ---------------------------------------------------------------------

/** Every guarded write aimed at one channel, or at one server. */
const CHANNEL_WRITES: Record<
  string,
  (h: Harness, channelId: string) => Promise<unknown>
> = {
  sendMessage: (h, id) => h.channel(id).sendMessage("hi"),
  createWebhook: (h, id) => h.channel(id).createWebhook("w"),
  search: (h, id) => h.channel(id).search({ query: "secret" }),
  searchWithUsers: (h, id) => h.channel(id).searchWithUsers({ query: "s" }),
  createThread: (h, id) => h.channel(id).createThread({ name: "t" }),
  createPost: (h, id) =>
    h.channel(id).createPost({ title: "t", message: {} } as never),
  createPoll: (h, id) => h.channel(id).createPoll({} as never),
  createSoftRes: (h, id) => h.channel(id).createSoftRes({} as never),
  scheduleMessage: (h, id) => h.channel(id).scheduleMessage({}, 1),
  createInteraction: (h, id) => h.channel(id).createInteraction("c"),
  interactWithMessage: (h, id) => h.channel(id).interactWithMessage(MSG, "c"),
  "follow from": (h, id) => h.channel(id).follow(OS, O_TEXT),
  "follow into": (h, id) => h.channel(O_TEXT).follow(OS, id),
  crosspostMessage: (h, id) => h.channel(id).crosspostMessage(MSG),
  sendCaption: (h, id) => h.channel(id).sendCaption("t", "en"),
  upload: (h, id) =>
    h.client.uploadFile(
      "attachments",
      new File(["x"], "a"),
      undefined,
      h.channel(id),
    ),
  "forward into": (h, id) => forwardable(h).forwardTo(id),
  "event channel": (h, id) =>
    h.client.calendarEvents.createForServer(OS, { channel: id } as never),
};

const SERVER_WRITES: Record<
  string,
  (h: Harness, serverId: string) => Promise<unknown>
> = {
  createForServer: (h, id) =>
    h.client.calendarEvents.createForServer(id, { title: "t" } as never),
  importLegacy: (h, id) => h.client.calendarEvents.importLegacy(id, O_TEXT),
  "event edit": (h, id) => {
    h.client.calendarEvents.create(EVENT, "event", calendarEvent(h), h.client, {
      _id: EVENT,
      server: id,
      title: "t",
    });
    return h.client.calendarEvents.get(EVENT)!.edit({ title: "x" });
  },
  "event picture": (h, id) =>
    h.client.uploadFile("attachments", new File(["x"], "a"), undefined, {
      serverId: id,
    }),
  "follow into server": (h, id) => h.channel(O_TEXT).follow(id, GROUP),
};

/** An event instance, made the way the collection makes one. */
function calendarEvent(h: Harness) {
  const made = h.client.calendarEvents.getOrCreate("seed", {
    _id: "seed",
    server: OS,
    title: "t",
  } as never);
  const Make = made.constructor as new (c: unknown, id: string) => never;
  return new Make(h.client.calendarEvents, EVENT);
}

function forwardable(h: Harness) {
  return h.client.messages.getOrCreate(MSG, row(MSG, GROUP) as never);
}

test("no content write leaves the device for a Protected server", async () => {
  // Control: `plainWriteRefusal` without the `isInPinnedServer` line -> all
  // go out
  for (const id of [TEXT, VOICE, THREAD]) {
    for (const [name, write] of Object.entries(CHANNEL_WRITES)) {
      const h = setup();
      await h.fire(READY);
      assert.equal(await refusal(() => write(h, id)), PINNED, `${name} ${id}`);
      assert.deepEqual(h.calls, [], `${name} made a request`);
    }
  }
  for (const [name, write] of Object.entries(SERVER_WRITES)) {
    const h = setup();
    await h.fire(READY);
    assert.equal(await refusal(() => write(h, PS)), PINNED, name);
    assert.deepEqual(h.calls, [], `${name} made a request`);
  }
});

test("drawing and watch-together answer refused, without a request", async () => {
  // Control: `sendAnnotation` without its `#plainWriteAllowed` line -> a
  // request goes out
  const h = setup();
  await h.fire(READY);
  const voice = h.channel(VOICE);
  assert.equal(await voice.sendAnnotation(OTHER, [], 1), false);
  assert.equal((await voice.startWatch({} as never)).ok, false);
  assert.equal((await voice.updateWatch({ playing: true } as never)).ok, false);
  assert.deepEqual(h.calls, []);

  assert.equal(await h.channel(O_TEXT).sendAnnotation(OTHER, [], 1), true);
  assert.equal(h.calls.length, 1);
});

test("ordinary servers and private chats take the same writes", async () => {
  // Control: `plainWriteRefusal` always answers the reason -> none goes out
  for (const [name, write] of Object.entries(CHANNEL_WRITES)) {
    for (const id of [O_TEXT, O_THREAD, GROUP]) {
      const h = setup(memory(), { _id: MSG2, channel: id, post: {} });
      await h.fire(READY);
      await refusal(() => write(h, id)).then(
        (reason) => assert.equal(reason, null, `${name} ${id}`),
        // The stand-in answer isn't always what the method reads
        () => undefined,
      );
      assert.equal(h.calls.length, 1, `${name} ${id} made no request`);
    }
  }
  for (const [name, write] of Object.entries(SERVER_WRITES)) {
    const h = setup(memory(), { _id: EVENT, server: OS, id: "f" });
    await h.fire(READY);
    assert.equal(await refusal(() => write(h, OS)), null, name);
    assert.equal(h.calls.length, 1, name);
  }
});

test("the pinned listing, which has no query, still works", async () => {
  const h = setup(memory(), [row(MSG, TEXT)]);
  await h.fire(READY);
  assert.deepEqual(await h.channel(TEXT).search({ pinned: true }), []);
  assert.equal(h.calls.length, 1);
});

test("a channel that isn't cached is checked by what is remembered of it", async () => {
  // Control: `guardPlainWrite` returns early for an id that isn't held ->
  // all go out; `respondToInteraction` checking only a given id -> the one
  // without it goes out
  const h = setup();
  await h.fire(READY);
  h.client.channels.delete(TEXT);
  for (const id of [TEXT, UNKNOWN]) {
    assert.equal(
      await refusal(() =>
        respondToInteraction(h.client, "i", "t", "text", { channelId: id }),
      ),
      PINNED,
    );
    assert.equal(await refusal(() => forwardable(h).forwardTo(id)), PINNED);
  }
  assert.equal(
    await refusal(() => respondToInteraction(h.client, "i", "t", "text")),
    PINNED,
  );
  const orphan = h.client.messages.getOrCreate(
    MSG2,
    row(MSG2, UNKNOWN) as never,
  );
  assert.equal(await refusal(() => orphan.edit({ content: "x" })), PINNED);
  assert.deepEqual(h.calls, []);

  // Without any Protected server nothing changes
  const plain = setup();
  await plain.fire(ready([server(OS)], O_CHANNELS));
  assert.equal(
    await refusal(() =>
      respondToInteraction(plain.client, "i", "t", "x", { channelId: UNKNOWN }),
    ),
    null,
  );
  assert.equal(
    await refusal(() => respondToInteraction(plain.client, "i", "t", "x")),
    null,
  );
  assert.equal(plain.calls.length, 2);
});

test("an attachment that names no target isn't uploaded while a server is Protected", async () => {
  // Control: `uploadFile` without its `attachments` case -> it goes out
  const upload = (h: Harness, tag: string) =>
    refusal(() => h.client.uploadFile(tag, new File(["x"], "a")));
  const h = setup();
  await h.fire(READY);
  assert.equal(await upload(h, "attachments"), PINNED);
  assert.deepEqual(h.calls, []);
  assert.equal(await upload(h, "icons"), null);

  const plain = setup();
  await plain.fire(ready([server(OS)], O_CHANNELS));
  assert.equal(await upload(plain, "attachments"), null);
});

test("icons, banners, avatars and profile pictures always upload", async () => {
  // Control: `uploadFile` refusing every upload without a target
  for (const checking of [false, true]) {
    const h = setup();
    await h.fire(READY);
    if (checking) h.client.protectedServers.setChecking();
    const tags = ["icons", "banners", "avatars", "backgrounds"];
    for (const tag of tags) {
      const send = () => h.client.uploadFile(tag, new File(["x"], "a"));
      assert.equal(await refusal(send), null, tag);
    }
    assert.equal(h.calls.length, tags.length);
  }
});

test("an edit and a forward out of a Protected server are refused", async () => {
  // Control: `Message.#isProtectedRow` asking `isProtectedChannel` -> the
  // forward goes out
  const h = setup();
  h.localRows.add(MSG);
  await h.fire(ready([server(PS)], [text(TEXT, PS), ...PRIVATE]));
  const cached = h.client.messages.getOrCreate(MSG, row(MSG, TEXT) as never);
  await h.fire(READY);
  h.localRows.clear();
  await assert.rejects(cached.edit({ content: "x" }), {
    name: "ProtectedChannelEditRefused",
  });
  await assert.rejects(cached.forwardTo(GROUP), {
    name: "ProtectedChannelUnavailable",
  });
  assert.deepEqual(h.calls, []);
});

test("while the native list isn't read, no server takes a write and private chats do", async () => {
  // Control: `plainWriteRefusal` without the `gate` line -> they go out
  const read = { serverIds: [PS], channels: [] as [string, string][] };
  const plainReady = ready(
    [server(PS), server(OS)],
    [...PS_CHANNELS, ...O_CHANNELS, ...PRIVATE],
  );
  for (const [name, write] of Object.entries(CHANNEL_WRITES)) {
    const h = setup();
    h.client.protectedServers.setChecking();
    await h.fire(plainReady);
    assert.equal(await refusal(() => write(h, O_TEXT)), CHECKING, name);
    assert.deepEqual(h.calls, [], `${name} made a request`);
  }
  for (const [name, write] of Object.entries(SERVER_WRITES)) {
    const h = setup();
    h.client.protectedServers.setChecking();
    await h.fire(plainReady);
    assert.equal(await refusal(() => write(h, OS)), CHECKING, name);
    assert.deepEqual(h.calls, [], `${name} made a request`);
  }

  const h = setup();
  h.client.protectedServers.setChecking();
  await h.fire(plainReady);
  assert.equal(await refusal(() => h.channel(DM).sendMessage("x")), null);
  assert.equal(await refusal(() => h.channel(GROUP).sendMessage("x")), null);
  assert.equal(h.calls.length, 2);

  // The answer: the storage was cleared, the native store still knew
  h.client.protectedServers.setNative(read);
  assert.equal(await refusal(() => h.channel(O_TEXT).sendMessage("x")), null);
  assert.equal(await refusal(() => h.channel(TEXT).sendMessage("x")), PINNED);
  assert.equal(h.channel(TEXT).refusesPlaintext, true);
});

test("a channel that claims to be a private chat but was seen in a server waits too", async () => {
  // Control: `plainWriteRefusal` letting every private type through ->
  // each goes out; `seenInServer` without one of its lines -> that one does
  const group = (id: string, extra: Json = {}) => ({
    _id: id,
    channel_type: "Group",
    recipients: [ME, OTHER],
    owner: ME,
    ...extra,
  });
  const protectedPins = JSON.stringify([X]);
  const ways: Record<string, (h: Harness) => unknown> = {
    "listed by a server": (h) =>
      h.fire(ready([server(OS, { channels: [X] })], [group(X)])),
    "named by its object": (h) =>
      h.fire(ready([server(OS)], [group(X, { server: OS })])),
    "relabelled in this session": async (h) => {
      await h.fire(ready([server(OS)], [text(X, OS)]));
      await h.fire({ type: "ChannelDelete", id: X });
      await h.fire({ type: "ChannelCreate", ...group(X) });
    },
    "with a thread's parent": (h) =>
      h.fire(ready([server(OS)], [group(X, { parent_channel: UNKNOWN })])),
    "held as a protected channel": (h) => {
      h.storage.data.set(`protected-channel-pins:${ME}`, protectedPins);
      return h.fire(ready([server(OS)], [group(X)]));
    },
  };
  for (const [way, arrive] of Object.entries(ways)) {
    const h = setup();
    h.client.protectedServers.setChecking();
    await arrive(h);
    await h.fire(ready([], PRIVATE));
    assert.equal(h.channel(X).type, "Group", way);
    assert.equal(h.client.seenInServer(X), true, way);
    const write = () =>
      respondToInteraction(h.client, "i", "t", "x", { channelId: X });
    assert.equal(await refusal(write), CHECKING, way);
    assert.deepEqual(h.calls, [], way);

    // Genuine private chats don't wait
    for (const id of [DM, GROUP]) {
      assert.equal(h.client.seenInServer(id), false);
      assert.equal(await refusal(() => h.channel(id).sendMessage("x")), null);
    }
    h.client.protectedServers.setNative("unavailable");
    assert.equal(await refusal(write), null, way);
  }
});

test("an event keeps its hidden channel when it is edited, unless that is Protected", async () => {
  // Control: `edit` guarding the linked channel as any other -> the first
  // is refused; not looking at it at all -> the others go out
  const edit = async (channel: string, data: Json = { title: "x" }) => {
    const h = setup(memory(), { _id: EVENT, server: OS, title: "x" });
    await h.fire(READY);
    // Remembered or listed, and no longer held
    h.client.channels.delete(TEXT);
    h.client.noteServerChannels(PS, [X]);
    h.client.calendarEvents.create(EVENT, "event", calendarEvent(h), h.client, {
      _id: EVENT,
      server: OS,
      channel,
      title: "t",
    });
    const event = h.client.calendarEvents.get(EVENT)!;
    const reason = await refusal(() => event.edit(data as never));
    assert.equal(h.calls.length, reason ? 0 : 1);
    return reason;
  };
  assert.equal(await edit(UNKNOWN), null);
  assert.equal(await edit(O_TEXT), null);
  assert.equal(await edit(TEXT), PINNED);
  assert.equal(await edit(X), PINNED);
  assert.equal(await edit(VOICE), PINNED);
  // A new channel must be known
  assert.equal(await edit(O_TEXT, { channel: UNKNOWN }), PINNED);
});

test("the app's guards are asked after, with the kind of the write", async () => {
  // Control: `guardPlainServerWrite` without `plainServerWriteGuard`
  const h = setup();
  await h.fire(READY);
  const asked: unknown[] = [];
  h.client.plainWriteGuard = (channel, kind) =>
    void asked.push([channel.id, kind]);
  h.client.plainServerWriteGuard = (serverId, kind) =>
    void asked.push([serverId, kind]);

  await refusal(() => CHANNEL_WRITES.createWebhook(h, GROUP));
  await refusal(() => CHANNEL_WRITES.search(h, DM)).catch(() => {});
  await refusal(() => CHANNEL_WRITES["follow from"](h, O_TEXT));
  await refusal(() => SERVER_WRITES.importLegacy(h, OS));
  await refusal(() => CHANNEL_WRITES.createWebhook(h, TEXT));
  assert.deepEqual(asked, [
    [GROUP, "webhook"],
    [DM, "search"],
    [O_TEXT, "follow"],
    [OS, "follow"],
    [O_TEXT, "follow"],
    [OS, "calendar"],
    [O_TEXT, "calendar"],
  ]);
});

// --- Rows ---------------------------------------------------------------------

test("a readable row is not stored, counted or announced in a Protected server", async () => {
  // Control: the Message handler without `refusesPlainRow` moves
  // lastMessageId; the ephemeral one without it reads a row that isn't there
  const h = setup();
  await h.fire(READY);
  for (const id of [TEXT, VOICE, THREAD, PROT]) {
    const extra = [
      {},
      { content: undefined, system: { type: "text", content: FORGED } },
      { webhook: { name: "w", avatar: null } },
    ];
    for (const fields of extra) {
      h.emitted.length = 0;
      await h.fire({ type: "Message", ...row(MSG, id, fields) });
      assert.equal(h.client.messages.has(MSG), false, id);
      assert.equal(h.channel(id).lastMessageId, undefined, id);
      assert.deepEqual(h.names(), [], id);
    }
    await h.fire({
      type: "InteractionEphemeralMessage",
      message: row(MSG, id),
    });
    assert.equal(h.client.messages.has(MSG), false, id);
    assert.deepEqual(h.names(), [], id);
  }

  // Everywhere else it is
  for (const [at, id] of [O_TEXT, O_THREAD, DM].entries()) {
    const msg = `01K6S00000000000000000008${at}`;
    await h.fire({ type: "Message", ...row(msg, id) });
    assert.equal(h.client.messages.get(msg)!.content, FORGED);
    assert.equal(h.channel(id).lastMessageId, msg);
  }
  assert.deepEqual(h.names(), Array(3).fill("messageCreate"));
});

test("an encrypted row is taken, and takes no readable update", async () => {
  const h = setup();
  await h.fire(READY);
  await h.fire({
    type: "Message",
    ...row(MSG, PROT, { encrypted: ENCRYPTED }),
  });
  const stored = h.client.messages.get(MSG)!;
  assert.deepEqual(stored.encrypted, ENCRYPTED);
  assert.equal(stored.content, "");

  // In a channel the server now calls ordinary: still only as encrypted
  await h.fire({
    type: "Message",
    ...row(MSG2, TEXT, { encrypted: ENCRYPTED }),
  });
  assert.equal(h.client.messages.get(MSG2)!.content, "");
  for (const [id, channel] of [
    [MSG, PROT],
    [MSG2, TEXT],
  ]) {
    await h.fire({
      type: "MessageUpdate",
      id,
      channel,
      data: { content: FORGED },
      clear: [],
    });
    await h.fire({
      type: "MessageAppend",
      id,
      channel,
      append: { embeds: [{ type: "Text", description: FORGED }] },
    });
    assert.equal(h.client.messages.get(id)!.content, "");
    assert.equal(h.client.messages.get(id)!.embeds, undefined);
  }
});

test("a row the adapter made here takes no readable update either", async () => {
  // Control: MessageUpdate without `isEncryptedRow` and with
  // `isProtectedRowEvent` asking `isProtectedChannel` -> the text lands
  const h = setup();
  await h.fire(READY);
  h.localRows.add(MSG);
  h.client.messages.getOrCreate(MSG, row(MSG, TEXT) as never);
  // Nor text of the server's while it is stored (control: hydration's
  // `isProtectedRow` asking `isProtectedChannel`)
  assert.equal(h.client.messages.get(MSG)!.content, "");
  h.client.messages.updateUnderlyingObject(MSG, "content", "decrypted");
  await h.fire({
    type: "MessageUpdate",
    id: MSG,
    channel: TEXT,
    data: { content: FORGED },
    clear: [],
  });
  assert.equal(h.client.messages.get(MSG)!.content, "decrypted");
});

test("an update of a row that isn't held brings no text in", async () => {
  // Control: `isProtectedRowEvent` asking `isProtectedChannel` -> a partial
  // with the forged text is stored and announced
  const h = setup();
  h.client.options.partials = true;
  await h.fire(READY);
  h.emitted.length = 0;
  await h.fire({
    type: "MessageUpdate",
    id: MSG,
    channel: TEXT,
    data: { content: FORGED },
    clear: [],
  });
  assert.notEqual(h.client.messages.get(MSG)?.content, FORGED);
  assert.ok(!h.names().includes("messageUpdate"));

  await h.fire({
    type: "MessageUpdate",
    id: MSG2,
    channel: O_TEXT,
    data: { content: FORGED },
    clear: [],
  });
  assert.equal(h.client.messages.get(MSG2)!.content, FORGED);
});

test("fetched rows that aren't encrypted are dropped", async () => {
  // Control: `getOrCreateIn` and `getOrCreate` without `refusesPlainRow`
  // -> MSG comes back
  const h = setup(memory(), [
    row(MSG, PROT),
    row(MSG2, PROT, { encrypted: ENCRYPTED }),
  ]);
  await h.fire(READY);
  assert.deepEqual(
    (await h.channel(PROT).fetchMessages()).map((message) => message.id),
    [MSG2],
  );

  h.state.answer = {
    messages: [row(MSG, TEXT)],
    users: [],
  };
  const page = await h.channel(TEXT).fetchMessagesWithUsers();
  assert.deepEqual(page.messages, []);

  h.state.answer = row(MSG, TEXT);
  await assert.rejects(h.channel(TEXT).fetchMessage(MSG));
  await assert.rejects(h.client.messages.fetch(TEXT, MSG));
  assert.equal(h.client.messages.has(MSG), false);

  h.state.answer = { posts: [], starters: [row(MSG, THREAD)] };
  const posts = await h.channel(O_TEXT).fetchPosts({ includeStarters: true });
  assert.deepEqual(posts.starters, []);
});

test("rows cached before the server was known go when the pin arrives", async () => {
  // Control: `onChange` without `#dropPlainRows` -> MSG stays
  const plain = ready(
    [server(PS), server(OS)],
    [...PS_CHANNELS, ...O_CHANNELS, ...PRIVATE],
  );
  const LOCAL = "01K6S000000000000000000063";
  const SAFE = "01K6S000000000000000000064";
  const pins: Record<string, (h: Harness) => unknown> = {
    "native list": (h) =>
      h.client.protectedServers.setNative({ serverIds: [PS], channels: [] }),
    update: (h) =>
      h.fire({
        type: "ServerUpdate",
        id: PS,
        data: { protected_mode: true },
        clear: [],
      }),
    "another tab": async (h) => {
      h.storage.data.set(PINS_KEY, JSON.stringify([PS]));
      await h.fire(plain);
    },
  };
  for (const [way, pin] of Object.entries(pins)) {
    const h = setup();
    await h.fire(plain);
    h.localRows.add(LOCAL);
    for (const [id, channel] of [
      [MSG, TEXT],
      [LOCAL, TEXT],
      [SAFE, O_TEXT],
    ]) {
      h.client.messages.getOrCreate(id, row(id, channel) as never);
    }
    h.client.messages.getOrCreate(
      MSG2,
      row(MSG2, PROT, { encrypted: ENCRYPTED }) as never,
    );
    h.emitted.length = 0;

    await pin(h);
    assert.equal(h.client.messages.has(MSG), false, way);
    for (const id of [LOCAL, MSG2, SAFE]) {
      assert.equal(h.client.messages.has(id), true, `${way} ${id}`);
    }
    const bulk = h.emitted.filter(([name]) => name === "messageDeleteBulk");
    assert.equal(bulk.length, 1, way);
    assert.equal((bulk[0][2] as { id: string }).id, TEXT, way);
  }
});

test("rows of a channel that turns out to be in a Protected server go too", async () => {
  // Control: `getOrCreate` of channels without `noteChannelServer` -> the
  // first; `noteChannelServer` without `#dropPlainRows` -> the thread's
  const h = setup();
  await h.fire(READY);
  await h.fire({ type: "Message", ...row(MSG, UNKNOWN) });
  assert.equal(h.client.messages.has(MSG), true);
  await h.fire({ type: "ChannelCreate", ...text(UNKNOWN, PS) });
  assert.equal(h.client.messages.has(MSG), false);

  // A thread the server files elsewhere, under a channel of PS
  const late = "01K6S000000000000000000052";
  await h.fire({ type: "Message", ...row(MSG2, late) });
  assert.equal(h.client.messages.has(MSG2), true);
  await h.fire({ type: "ChannelCreate", ...thread(late, OS, TEXT) });
  assert.equal(h.client.messages.has(MSG2), false);
});

test("a send answered with a row of a Protected server stores nothing readable", async () => {
  // Control: `getOrCreate` without `refusesPlainRow` -> stored, announced
  const h = setup(memory(), row(MSG, TEXT));
  await h.fire(READY);
  const sent = await h.channel(GROUP).sendMessage("mine");
  assert.equal(sent.id, MSG);
  assert.equal(h.client.messages.has(MSG), false);
  assert.ok(!h.names().includes("messageCreate"));
});

// --- Other readable things the server can push ------------------------------------

test("scheduled messages of a Protected server are neither kept nor announced", async () => {
  // Control: the MessageScheduled handler, `fetchScheduledMessages` or
  // `#dropPlainRows` without its check -> forged text is kept
  const scheduled = (id: string, channel: string) => ({
    _id: id,
    channel,
    author: ME,
    scheduled_at: 1,
    status: "Pending",
    data: { content: FORGED },
  });
  const h = setup();
  await h.fire(READY);
  const kept = () => [...h.client.scheduledMessages.keys()];
  h.emitted.length = 0;
  for (const channel of [TEXT, PROT, VOICE, THREAD]) {
    await h.fire({
      type: "MessageScheduled",
      message: scheduled("s", channel),
    });
  }
  assert.deepEqual([kept(), h.names()], [[], []]);
  await h.fire({ type: "MessageScheduled", message: scheduled("s", O_TEXT) });
  assert.deepEqual([kept(), h.names()], [["s"], ["scheduledMessageCreate"]]);

  // Asked for one channel, answered with rows of others
  h.state.answer = [scheduled("a", TEXT), scheduled("b", O_TEXT)];
  assert.deepEqual(await h.channel(TEXT).fetchScheduledMessages(), []);
  const rows = await h.channel(O_TEXT).fetchScheduledMessages();
  assert.deepEqual(
    rows.map((each) => each._id),
    ["b"],
  );
  assert.deepEqual(kept(), ["b"]);
  h.state.answer = scheduled("c", PROT);
  await h.channel(O_TEXT).scheduleMessage({}, 1);
  assert.deepEqual(kept(), ["b"]);

  // Kept from before the server was known to be Protected
  h.emitted.length = 0;
  h.client.protectedServers.add(OS);
  assert.deepEqual(kept(), []);
  assert.deepEqual(
    h.emitted.filter(([name]) => name === "scheduledMessageCancel"),
    [["scheduledMessageCancel", "b", O_TEXT]],
  );
});

test("calendar events, captions, drawing and watch-together don't get in", async () => {
  // Control: the handlers without their refusals -> each is announced
  const h = setup();
  await h.fire(READY);
  const push = async (of: string, channel: string) => {
    h.emitted.length = 0;
    const event = { _id: EVENT, server: of, title: FORGED };
    for (const type of ["Create", "Update", "Invite"]) {
      await h.fire({ type: `CalendarEvent${type}`, event });
    }
    await h.fire({ type: "CallCaption", channel_id: channel, text: FORGED });
    await h.fire({ type: "CallAnnotation", channel_id: channel, strokes: [] });
    await h.fire({ type: "WatchSessionUpdate", channel_id: channel });
    return h.names();
  };
  assert.deepEqual(await push(PS, VOICE), []);
  assert.equal(h.client.calendarEvents.has(EVENT), false);
  assert.equal((await push(OS, O_TEXT)).length, 6);

  h.state.answer = [
    { event: { _id: EVENT, server: PS, title: FORGED }, occurrences: [1] },
  ];
  assert.deepEqual(await h.client.calendarEvents.listForServer(PS, 0, 1), []);
  assert.deepEqual(await h.client.calendarEvents.listUpcoming(0, 1), []);
});

// --- The rest of the server's answers ------------------------------------------------

test("ServerProtectionChanged names the server, cached or not", async () => {
  // Control: the handler without its emit
  const h = setup();
  await h.fire({ type: "ServerProtectionChanged", server_id: PS });
  await h.fire({ type: "ServerProtectionChanged" });
  assert.deepEqual(h.emitted, [["serverProtectionChanged", PS]]);
  assert.equal(h.client.protectedServers.has(PS), false);
});

test("an invite says what it leads to, and a listed server's always does", async () => {
  // Control: `serverProtected` without the list -> the last line fails
  const h = setup();
  const invite = (extra: Json) =>
    PublicChannelInvite.from(h.client, {
      type: "Server",
      code: "abc",
      server_id: PS,
      ...extra,
    } as never) as unknown as {
      serverProtected: boolean;
      serverOwnerStaff?: boolean;
    };
  assert.equal(invite({}).serverProtected, false);
  assert.equal(invite({}).serverOwnerStaff, undefined);
  const on = invite({ server_protected: true, server_owner_staff: false });
  assert.deepEqual([on.serverProtected, on.serverOwnerStaff], [true, false]);
  assert.equal(h.client.protectedServers.has(PS), false, "a look is no join");

  h.client.protectedServers.add(PS);
  assert.equal(invite({}).serverProtected, true);
});

test("the Protected server routes", async () => {
  const h = setup();
  await h.fire(READY);
  const it = h.client.servers.get(PS)!;
  await it.fetchProtectedState();
  await it.fetchProtectedMembers();
  await it.fetchProtectedMembers("5-x");
  await it.requestSeat();
  await it.setProtectedGrant(5);
  await it.reserveProtectedChannel();
  h.state.answer = text(UNKNOWN, PS, { protected: true });
  const body = { channel_id: UNKNOWN, name: "n", protect: { seat_list: {} } };
  const made = await it.createProtectedChannel(body);
  assert.equal(h.client.isProtectedChannel(made.id), true);
  assert.equal(h.client.protectedPins.has(made.id), true);
  assert.equal(made.refusesPlaintext, false);

  assert.deepEqual(
    h.calls.map((call) => [call.method, call.path, call.body]),
    [
      ["GET", `/servers/${PS}/protected_state`, undefined],
      ["GET", `/servers/${PS}/protected_members`, undefined],
      ["GET", `/servers/${PS}/protected_members?after=5-x`, undefined],
      ["POST", `/servers/${PS}/seat_request`, undefined],
      ["PUT", `/servers/${PS}/protected_entitlement`, { seats: 5 }],
      ["POST", `/servers/${PS}/protected_channels/reserve`, undefined],
      ["POST", `/servers/${PS}/protected_channels`, body],
    ],
  );
});

test("a new channel the server made ordinary all the same is refused", async () => {
  const h = setup();
  await h.fire(READY);
  h.state.answer = text(UNKNOWN, PS);
  const made = await h.client.servers
    .get(PS)!
    .createProtectedChannel({} as never);
  assert.equal(made.refusesPlaintext, true);
});

test("the seat list write can say that the app knows Protected servers", async () => {
  // Control: another name in `PROTECTED_SERVER_HEADERS`
  const { PROTECTED_SERVER_HEADERS } = await loadSrc<{
    PROTECTED_SERVER_HEADERS: Record<string, string>;
  }>("index.ts");
  const h = setup();
  await h.client.channels.apiReq("PUT", `/channels/${PROT}/seats`, {
    body: { version: 2 },
    headers: PROTECTED_SERVER_HEADERS,
  });
  assert.equal(h.calls[0].headers["X-Protected-Server"], "1");
  await h.client.channels.apiReq("PUT", `/channels/${PROT}/seats`, {
    body: { version: 2 },
  });
  assert.equal("X-Protected-Server" in h.calls[1].headers, false);
});

test("a staff account has no special powers in a Protected server", async () => {
  // Control: the calculator's shortcut without `!inProtectedServer`
  const h = setup();
  await h.fire(READY);
  h.client.users.updateUnderlyingObject(ME, "privileged", true);
  assert.equal(h.client.user!.privileged, true);
  const may = (target: { permission: bigint }) => target.permission !== 0n;
  assert.equal(may(h.client.servers.get(OS)!), true);
  assert.equal(may(h.channel(O_TEXT)), true);
  assert.equal(may(h.client.servers.get(PS)!), false);
  assert.equal(may(h.channel(TEXT)), false);

  // The owner is one through owning it
  h.client.servers.updateUnderlyingObject(PS, "ownerId", ME);
  assert.equal(may(h.client.servers.get(PS)!), true);
  assert.equal(may(h.channel(TEXT)), true);
});

test("a guest gets nothing in any channel of a Protected server", async () => {
  // Control: the guest step asking `isProtectedChannel` -> TEXT and VOICE
  // are open
  const h = setup();
  await h.fire(READY);
  h.client.users.updateUnderlyingObject(ME, "guestInfo", {} as never);
  assert.equal(h.client.user!.guest, true);
  for (const id of [PS, OS]) {
    h.client.servers.updateUnderlyingObject(
      id,
      "defaultPermissions",
      1048576 as never,
    );
  }
  assert.notEqual(h.channel(O_TEXT).permission, 0n);
  for (const id of [TEXT, VOICE, PROT, THREAD]) {
    assert.equal(h.channel(id).permission, 0n, id);
  }
});
