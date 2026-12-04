/**
 * Protected-channel files (S3): what the SDK accepts, refuses and stores.
 *
 * - `sendMessage` hands `protectedFiles` to `e2ee.handleProtectedSend` as
 *   given. On every other channel, and on every other route that takes
 *   message data, a value is refused with `ProtectedFieldRefusedClient`
 *   before any request and before the DM / Group adapter arms. Nothing
 *   strips it: an empty list or null carries nothing and is the only thing
 *   left out of a plaintext body.
 * - `Message.blobIds` comes from the row's `blob_ids` however the row
 *   arrives, is empty when the field is absent, and is all or nothing when it
 *   is malformed. No MessageUpdate changes it.
 *
 * Run from the package root:
 *
 *   node --test --conditions=browser test/protectedFiles.test.ts
 *
 * To run the same cases against another `src/` tree, set `STOATJS_SRC`
 * (see loadSrc.ts).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { loadSrc } from "./loadSrc.ts";

type ClientModule = typeof import("../src/Client.ts");
type EventsModule = typeof import("../src/events/v1.ts");
type ProtectedModule = typeof import("../src/lib/protected.ts");
type StoatClient = InstanceType<ClientModule["Client"]>;
type StoatChannel = ReturnType<StoatClient["channels"]["getOrCreate"]>;

const { Client } = await loadSrc<ClientModule>("Client.ts");
const { handleEvent } = await loadSrc<EventsModule>("events/v1.ts");
const {
  PROTECTED_REFUSED_SEND_FIELDS,
  PROTECTED_STRIPPED_FIELDS,
  ProtectedChannelEditRefused,
  ProtectedChannelUnavailable,
  ProtectedFieldRefusedClient,
} = await loadSrc<ProtectedModule>("lib/protected.ts");

// Passing a configuration stops the constructor fetching `/` for one
const CONFIG = {
  revolt: "test",
  features: {
    autumn: { enabled: false, url: "" },
    january: { enabled: false, url: "" },
  },
  ws: "ws://127.0.0.1:9",
  app: "",
  vapid: "",
  build: {},
};

const ME = "01K6S000000000000000000001";
const OTHER = "01K6S000000000000000000002";
const SERVER = "01K6S000000000000000000003";
const PROTECTED = "01K6S000000000000000000004";
const PINNED = "01K6S000000000000000000005";
const PLAIN = "01K6S000000000000000000006";
const DM = "01K6S000000000000000000007";
const GROUP = "01K6S000000000000000000008";
const SAVED = "01K6S000000000000000000009";
const FORUM = "01K6S00000000000000000000A";
const THREAD = "01K6S00000000000000000000B";
const PROTECTED_THREAD = "01K6S00000000000000000000C";
const RELABELLED = "01K6S00000000000000000000D";
const MSG = "01K6S00000000000000000000E";
const KEY = "01K6S00000000000000000000F";
const BLOB_A = "01K6S00000000000000000000G";
const BLOB_B = "01K6S00000000000000000000H";
const BLOB_C = "01K6S00000000000000000000J";

const FILES = ["local-1", "local-2"];

const ENCRYPTED = {
  v: 1,
  group_id: "g",
  epoch: 3,
  sender_device_id: "d",
  nonce: "n",
  ciphertext: "c",
  sig: "s",
};

/** Ordinary channels of every kind, including a protected channel's thread. */
const ORDINARY: [string, string, Record<string, unknown>][] = [
  [
    "server text",
    PLAIN,
    { channel_type: "TextChannel", server: SERVER, name: "p" },
  ],
  [
    "DM",
    DM,
    { channel_type: "DirectMessage", active: true, recipients: [ME, OTHER] },
  ],
  [
    "group",
    GROUP,
    { channel_type: "Group", name: "g", owner: OTHER, recipients: [ME] },
  ],
  ["saved messages", SAVED, { channel_type: "SavedMessages", user: ME }],
  ["forum", FORUM, { channel_type: "Forum", server: SERVER, name: "f" }],
  [
    "thread",
    THREAD,
    { channel_type: "Thread", server: SERVER, parent: PLAIN, name: "t" },
  ],
  [
    "thread of a protected parent",
    PROTECTED_THREAD,
    { channel_type: "Thread", server: SERVER, parent: PROTECTED, name: "pt" },
  ],
];

type FetchCall = { method: string; url: string; body: string };
type SendCall = { channelId: string; data: unknown; key: string };

type Harness = {
  client: StoatClient;
  fetches: FetchCall[];
  /** Adapter arms reached by a send */
  reached: string[];
  /** Plain-write guard runs */
  guarded: string[];
  sends: SendCall[];
  channel: (id: string) => StoatChannel;
};

/**
 * A fresh offline client whose `fetch` records every request. With
 * `withAdapter`, the DM / Group arms answer null (plaintext) so only the
 * refusal stands between the data and the message route.
 */
function setup(withAdapter = true): Harness {
  const fetches: FetchCall[] = [];
  globalThis.fetch = ((url: unknown, init?: RequestInit) => {
    fetches.push({
      method: String(init?.method ?? "GET").toUpperCase(),
      url: String(url),
      body: String(init?.body ?? ""),
    });
    return Promise.resolve(
      new Response(
        JSON.stringify({ _id: MSG, channel: PLAIN, author: ME, content: "x" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
  }) as never;

  const client = new Client({ autoReconnect: false }, CONFIG as never);
  client.user = client.users.getOrCreate(ME, {
    _id: ME,
    username: "me",
    discriminator: "0001",
    relationship: "User",
    online: true,
  } as never);

  for (const [, id, shape] of ORDINARY) {
    client.channels.getOrCreate(id, { _id: id, ...shape } as never);
  }
  for (const id of [PROTECTED, PINNED]) {
    client.channels.getOrCreate(id, {
      _id: id,
      channel_type: "TextChannel",
      server: SERVER,
      name: id,
      ...(id === PROTECTED ? { protected: true } : {}),
    } as never);
  }
  client.protectedPins.add(PINNED);

  const reached: string[] = [];
  const guarded: string[] = [];
  const sends: SendCall[] = [];
  client.plainWriteGuard = (_channel, kind) => void guarded.push(kind);
  if (withAdapter) {
    client.e2ee = {
      isEncryptedMessage: () => false,
      handleDirectMessageSend: () => {
        reached.push("dm");
        return Promise.resolve(null);
      },
      handleGroupMessageSend: () => {
        reached.push("group");
        return Promise.resolve(null);
      },
      handleProtectedSend: (
        channel: { id: string },
        data: unknown,
        key: string,
      ) => {
        reached.push("protected");
        sends.push({ channelId: channel.id, data, key });
        return Promise.resolve({ id: MSG });
      },
    } as never;
  }

  return {
    client,
    fetches,
    reached,
    guarded,
    sends,
    channel: (id) => client.channels.get(id)!,
  };
}

/** Settle a promise within `ms`, so a send stuck on a request still fails. */
async function settle<T>(
  promise: Promise<T> | undefined,
  ms = 500,
): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("send did not settle")), ms);
  });
  try {
    return { ok: true, value: (await Promise.race([promise, timeout])) as T };
  } catch (error) {
    return { ok: false, error };
  } finally {
    clearTimeout(timer);
  }
}

/** The call was refused for `protectedFiles` and reached nothing. */
function assertRefused(
  h: Harness,
  result: { ok: boolean; error?: unknown },
  label: string,
): void {
  const error = result.error;
  assert.ok(
    error instanceof ProtectedFieldRefusedClient &&
      error.field === "protectedFiles" &&
      error.name === "ProtectedFieldRefusedClient",
    `${label}: got ${String(error)}`,
  );
  assert.deepEqual(h.fetches, [], `${label} made a request`);
  assert.deepEqual(h.reached, [], `${label} reached an adapter arm`);
  assert.deepEqual(h.guarded, [], `${label} got as far as the plain guard`);
}

// --- sendMessage ---------------------------------------------------------

test("protectedFiles on any channel that is not protected is refused before any request", async () => {
  for (const [label, id] of ORDINARY) {
    for (const withAdapter of [false, true]) {
      const h = setup(withAdapter);
      assert.equal(h.client.isProtectedChannel(id), false, label);
      const result = await settle(
        h.channel(id).sendMessage({ content: "x", protectedFiles: FILES }, KEY),
      );
      assertRefused(h, result, `${label}${withAdapter ? " + adapter" : ""}`);
    }
  }
});

test("a reply carries protectedFiles to the same refusal", async () => {
  const h = setup();
  const message = h.client.messages.getOrCreate(MSG, {
    _id: MSG,
    channel: PLAIN,
    author: OTHER,
    content: "x",
  } as never);
  const result = await settle(
    message.reply({ content: "x", protectedFiles: FILES } as never),
  );
  assertRefused(h, result, "reply");
});

test("any value is refused, whatever its type", async () => {
  for (const value of ["local-1", {}, 1, true, "", false, [null]]) {
    const h = setup();
    const result = await settle(
      h.channel(PLAIN).sendMessage({
        content: "x",
        protectedFiles: value,
      } as never),
    );
    assertRefused(h, result, JSON.stringify(value));
  }
});

test("an empty, null or absent protectedFiles sends as usual and is never in the body", async () => {
  for (const value of [[], null, undefined]) {
    const h = setup(false);
    const result = await settle(
      h.channel(PLAIN).sendMessage({
        content: "x",
        protectedFiles: value,
      } as never),
    );
    assert.equal(result.ok, true, JSON.stringify(value));
    const posts = h.fetches.filter((call) => call.url.includes("/messages"));
    assert.equal(posts.length, 1);
    assert.deepEqual(JSON.parse(posts[0].body), { content: "x" });
  }
});

test("a protected or pinned channel hands protectedFiles to the adapter as given", async () => {
  for (const id of [PROTECTED, PINNED]) {
    const h = setup();
    const result = await settle(
      h.channel(id).sendMessage(
        {
          content: "",
          replies: [{ id: MSG, mention: false }],
          flags: 1,
          protectedFiles: FILES,
        },
        KEY,
      ),
    );
    assert.equal(result.ok, true);
    assert.deepEqual(h.sends, [
      {
        channelId: id,
        data: {
          content: "",
          replies: [{ id: MSG, mention: false }],
          flags: 1,
          protectedFiles: ["local-1", "local-2"],
        },
        key: KEY,
      },
    ]);
    assert.deepEqual(h.reached, ["protected"]);
    assert.deepEqual(h.fetches, [], "the SDK makes no request of its own");
  }
});

test("protectedFiles does not lift the refusal of the other fields", async () => {
  assert.ok(
    !(PROTECTED_REFUSED_SEND_FIELDS as readonly string[]).includes(
      "protectedFiles",
    ),
  );
  for (const field of ["attachments", "e2eeAttachments"]) {
    const h = setup();
    const result = await settle(
      h.channel(PROTECTED).sendMessage({
        content: "x",
        protectedFiles: FILES,
        [field]: ["01"],
      } as never),
    );
    assert.ok(
      !result.ok &&
        result.error instanceof ProtectedFieldRefusedClient &&
        result.error.field === field,
    );
    assert.deepEqual(h.reached, []);
    assert.deepEqual(h.fetches, []);
  }
});

test("without an adapter a protected send with files throws and posts nothing", async () => {
  const h = setup(false);
  const result = await settle(
    h.channel(PROTECTED).sendMessage({ protectedFiles: FILES }),
  );
  assert.ok(!result.ok && result.error instanceof ProtectedChannelUnavailable);
  assert.deepEqual(h.fetches, []);
});

test("a pinned id the server relabels refuses a send with files in every type", async () => {
  for (const [label, , shape] of ORDINARY.slice(1)) {
    const h = setup();
    h.client.channels.getOrCreate(RELABELLED, {
      _id: RELABELLED,
      ...shape,
    } as never);
    h.client.protectedPins.add(RELABELLED);
    const result = await settle(
      h.channel(RELABELLED).sendMessage({ protectedFiles: FILES }),
    );
    assert.ok(
      !result.ok && result.error instanceof ProtectedChannelUnavailable,
      label,
    );
    assert.deepEqual(h.reached, [], label);
    assert.deepEqual(h.fetches, [], label);
  }
});

// --- other routes that take message data ---------------------------------

const ROUTES: [
  string,
  string,
  (h: Harness, extra: Record<string, unknown>) => Promise<unknown>,
][] = [
  [
    "scheduleMessage",
    "/scheduled_messages",
    (h, extra) =>
      h
        .channel(PLAIN)
        .scheduleMessage(
          { content: "x", ...extra } as never,
          Date.now() + 60_000,
        ),
  ],
  [
    "createPost (starter)",
    "/posts",
    (h, extra) =>
      h
        .channel(FORUM)
        .createPost({ title: "t", message: { content: "x", ...extra } }),
  ],
  [
    "createPost (top level)",
    "/posts",
    (h, extra) =>
      h.channel(FORUM).createPost({
        title: "t",
        message: { content: "x" },
        ...extra,
      } as never),
  ],
  [
    "createThread",
    "/threads",
    (h, extra) =>
      h.channel(PLAIN).createThread({ name: "t", ...extra } as never),
  ],
  [
    "createPoll",
    "/polls",
    (h, extra) =>
      h
        .channel(PLAIN)
        .createPoll({ question: "q", answers: ["a"], ...extra } as never),
  ],
  [
    "createSoftRes",
    "/softres",
    (h, extra) =>
      h.channel(PLAIN).createSoftRes({ title: "t", ...extra } as never),
  ],
  [
    "Message.edit",
    "/messages/",
    (h, extra) =>
      h.client.messages
        .getOrCreate(MSG, {
          _id: MSG,
          channel: PLAIN,
          author: ME,
          content: "x",
        } as never)
        .edit({ content: "y", ...extra } as never),
  ],
];

test("every other route that takes message data refuses protectedFiles before any request", async () => {
  for (const [name, , run] of ROUTES) {
    const h = setup();
    const result = await settle(run(h, { protectedFiles: FILES }));
    assertRefused(h, result, name);
  }

  // Control: the same calls without it do reach their route
  for (const [name, route, run] of ROUTES) {
    const h = setup();
    await settle(run(h, {}));
    assert.ok(
      h.fetches.some((call) => call.url.includes(route)),
      `${name} never reached ${route}`,
    );
  }
});

test("an edit of a protected row stays refused as an edit", async () => {
  const h = setup();
  const row = h.client.messages.getOrCreate(MSG, {
    _id: MSG,
    channel: PROTECTED,
    author: ME,
    encrypted: ENCRYPTED,
  } as never);
  const result = await settle(row.edit({ protectedFiles: FILES } as never));
  assert.ok(!result.ok && result.error instanceof ProtectedChannelEditRefused);
  assert.deepEqual(h.fetches, []);
});

// --- blobIds -------------------------------------------------------------

function row(extra: Record<string, unknown> = {}) {
  return {
    _id: MSG,
    channel: PROTECTED,
    author: OTHER,
    nonce: KEY,
    encrypted: ENCRYPTED,
    ...extra,
  };
}

function fire(client: StoatClient, event: Record<string, unknown>) {
  return handleEvent(client, event as never, (() => {}) as never);
}

test("blob_ids hydrates on a live row, a fetched page, a single fetch and a send answer", async () => {
  const ids = [BLOB_B, BLOB_A];

  const live = setup();
  await fire(live.client, { type: "Message", ...row({ blob_ids: ids }) });
  assert.deepEqual(live.client.messages.get(MSG)!.blobIds, ids);

  const page = setup();
  (page.client.api as unknown as { get: unknown }).get = () =>
    Promise.resolve([row({ blob_ids: ids })]);
  const [first] = await page.channel(PROTECTED).fetchMessages();
  assert.deepEqual(first.blobIds, ids);

  const single = setup();
  (single.client.api as unknown as { get: unknown }).get = () =>
    Promise.resolve(row({ blob_ids: ids }));
  assert.deepEqual(
    (await single.client.messages.fetch(PROTECTED, MSG)).blobIds,
    ids,
  );

  // What the adapter does with the answer of its own POST
  const sent = setup();
  assert.deepEqual(
    sent.client.messages.getOrCreate(MSG, row({ blob_ids: ids }) as never, true)
      .blobIds,
    ids,
  );
});

test("a row without blob_ids (a message without files, an older server) has none", async () => {
  const h = setup();
  await fire(h.client, { type: "Message", ...row() });
  const message = h.client.messages.get(MSG)!;
  assert.deepEqual(message.blobIds, []);
  assert.deepEqual(message.encrypted, ENCRYPTED);
});

test("malformed blob_ids reads as none, and never as a shortened list", async () => {
  const bad: unknown[] = [
    null,
    "",
    BLOB_A,
    { 0: BLOB_A, length: 1 },
    1,
    true,
    [BLOB_A, 1, BLOB_B],
    [null, BLOB_A],
    [[BLOB_A]],
    [BLOB_A, undefined],
  ];
  for (const value of bad) {
    const h = setup();
    await fire(h.client, { type: "Message", ...row({ blob_ids: value }) });
    const message = h.client.messages.get(MSG)!;
    assert.deepEqual(message.blobIds, [], JSON.stringify(value));
    assert.deepEqual(
      message.encrypted,
      ENCRYPTED,
      "the row itself is kept for the adapter",
    );
  }
});

test("blobIds is the wire field only, and a copy that cannot change the row", async () => {
  const h = setup();
  const wire = [BLOB_A];
  h.client.messages.getOrCreate(
    MSG,
    row({ blob_ids: wire, blobIds: [BLOB_C] }) as never,
  );
  const message = h.client.messages.get(MSG)!;
  assert.deepEqual(message.blobIds, [BLOB_A]);

  wire.push(BLOB_B);
  message.blobIds.push(BLOB_C);
  assert.deepEqual(message.blobIds, [BLOB_A]);
  // Plain data: it crosses a structured-clone bridge as it is
  assert.deepEqual(structuredClone(message.blobIds), [BLOB_A]);
});

test("blob_ids is not one of the stripped fields: a protected row keeps it", () => {
  assert.ok(
    !(PROTECTED_STRIPPED_FIELDS as readonly string[]).includes("blob_ids"),
  );
});

test("MessageUpdate on a protected row never changes blobIds", async () => {
  for (const before of [[BLOB_A, BLOB_B], undefined]) {
    for (const data of [
      { blob_ids: [BLOB_C] },
      { blob_ids: [] },
      { blob_ids: null },
      { blobIds: [BLOB_C] },
      { blob_ids: [BLOB_C], pinned: true },
      { blob_ids: [BLOB_C], encrypted: ENCRYPTED },
      { blob_ids: [BLOB_C], content: "x", edited: new Date().toISOString() },
    ]) {
      const h = setup();
      await fire(h.client, {
        type: "Message",
        ...row(before ? { blob_ids: before } : {}),
      });
      await fire(h.client, {
        type: "MessageUpdate",
        id: MSG,
        channel: PROTECTED,
        data,
        clear: ["BlobIds"],
      });
      const message = h.client.messages.get(MSG)!;
      assert.deepEqual(message.blobIds, before ?? [], JSON.stringify(data));
      assert.equal(message.pinned, "pinned" in data ? true : false);
      assert.equal(message.editedAt, undefined);
    }
  }
});

test("MessageUpdate on an encrypted row of a channel not known protected never changes blobIds", async () => {
  const h = setup();
  await fire(h.client, {
    type: "Message",
    ...row({ channel: PLAIN, blob_ids: [BLOB_A] }),
  });
  await fire(h.client, {
    type: "MessageUpdate",
    id: MSG,
    channel: PLAIN,
    data: { blob_ids: [BLOB_C] },
  });
  assert.deepEqual(h.client.messages.get(MSG)!.blobIds, [BLOB_A]);
});

test("MessageUpdate on an ordinary row never sets blobIds, and still applies the rest", async () => {
  const h = setup();
  await fire(h.client, {
    type: "Message",
    _id: MSG,
    channel: PLAIN,
    author: OTHER,
    content: "x",
  });
  await fire(h.client, {
    type: "MessageUpdate",
    id: MSG,
    channel: PLAIN,
    data: { content: "y", blob_ids: [BLOB_C] },
  });
  const message = h.client.messages.get(MSG)!;
  assert.deepEqual(message.blobIds, []);
  assert.equal(message.content, "y");
});

test("a replayed Message event for a stored row does not change blobIds", async () => {
  const h = setup();
  await fire(h.client, { type: "Message", ...row({ blob_ids: [BLOB_A] }) });
  await fire(h.client, { type: "Message", ...row({ blob_ids: [BLOB_C] }) });
  assert.deepEqual(h.client.messages.get(MSG)!.blobIds, [BLOB_A]);
});
