/**
 * A `MessageUpdate` marks a message as edited only when the server says it
 * was: the update carries `edited`.
 *
 * The server publishes `MessageUpdate` for more than edits: a pin, an unpin,
 * cleared reactions, a crosspost flag, a thread id, and the attachments left
 * after a takedown or the large-attachment cleanup took some. None of those
 * carries `edited`, and none may show the message as edited.
 *
 * Run from the package root:
 *
 *   node --test --conditions=browser test/messageUpdateEdited.test.ts
 *
 * To run the same cases against another `src/` tree, set `STOATJS_SRC`
 * (see loadSrc.ts).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { loadSrc } from "./loadSrc.ts";

type ClientModule = typeof import("../src/Client.ts");
type EventsModule = typeof import("../src/events/v1.ts");
type StoatClient = InstanceType<ClientModule["Client"]>;

const { Client } = await loadSrc<ClientModule>("Client.ts");
const { handleEvent } = await loadSrc<EventsModule>("events/v1.ts");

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
/** Protected. */
const X = "01K6S000000000000000000004";
/** Ordinary. */
const Z = "01K6S000000000000000000005";
const MSG = "01K6S00000000000000000000A";
const MSG_X = "01K6S00000000000000000000B";

/** When the server says the message was edited: well before the test runs. */
const EDITED = "2026-01-02T03:04:05.000Z";
const EARLIER = "2025-06-07T08:09:10.000Z";

type ServerEvent = { type: string } & Record<string, unknown>;

type Harness = {
  client: StoatClient;
  emitted: string[];
  fire: (event: ServerEvent) => Promise<void>;
};

function noop(): void {}

function file(id: string) {
  return {
    _id: id,
    tag: "attachments",
    filename: `${id}.bin`,
    metadata: { type: "File" },
    content_type: "application/octet-stream",
    size: 1,
  };
}

/**
 * An offline client holding one row in ordinary Z and one in protected X,
 * each as the server would answer a fetch with it.
 */
async function world(extra: Record<string, unknown> = {}): Promise<Harness> {
  const data = new Map<string, string>();
  globalThis.fetch = (() =>
    Promise.resolve(
      new Response("[]", {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    )) as never;
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };

  const client = new Client(
    { autoReconnect: false, syncUnreads: true },
    CONFIG as never,
  );
  client.e2ee = {
    isEncryptedMessage: () => false,
    onChannelProtected: noop,
    onProtectedFlagStripped: noop,
    onProtectedMessage: noop,
    decryptProtectedHistory: noop,
    onEvent: noop,
  } as never;

  const emitted: string[] = [];
  const emit = client.emit.bind(client) as (
    name: string,
    ...args: unknown[]
  ) => unknown;
  (client as unknown as { emit: typeof emit }).emit = (name, ...args) => {
    emitted.push(name);
    return emit(name, ...args);
  };

  const fire = (event: ServerEvent) =>
    handleEvent(client, event as never, noop as never);

  const channelOf = (id: string, more = {}) => ({
    _id: id,
    channel_type: "TextChannel",
    server: SERVER,
    name: `name-${id}`,
    ...more,
  });
  await fire({
    type: "Ready",
    users: [
      {
        _id: ME,
        username: "me",
        discriminator: "0001",
        relationship: "User",
        online: true,
      },
    ],
    servers: [],
    channels: [channelOf(X, { protected: true }), channelOf(Z)],
    members: [],
    emojis: [],
  });
  client.user = client.users.get(ME);
  assert.equal(client.isProtectedChannel(X), true);
  assert.equal(client.isProtectedChannel(Z), false);

  const serve = (answer: unknown) => {
    (client.api as unknown as { get: unknown }).get = () =>
      Promise.resolve(answer);
  };
  serve([
    {
      _id: MSG,
      channel: Z,
      author: OTHER,
      content: "text",
      attachments: [file("FILE_A"), file("FILE_B")],
      ...extra,
    },
  ]);
  await client.channels.get(Z)!.fetchMessages();
  serve([{ _id: MSG_X, channel: X, author: OTHER }]);
  await client.channels.get(X)!.fetchMessages();

  emitted.length = 0;
  return { client, emitted, fire };
}

function raw(h: Harness, id = MSG) {
  return h.client.messages.getUnderlyingObject(id);
}

/** `editedAt` as milliseconds, or `undefined` when the row has none. */
function editedMs(h: Harness, id = MSG): number | undefined {
  return raw(h, id).editedAt?.getTime();
}

function attachmentIds(h: Harness): string[] | undefined {
  return raw(h).attachments?.map((attachment) => attachment.id);
}

function update(data: unknown, more: Record<string, unknown> = {}) {
  return { type: "MessageUpdate", id: MSG, channel: Z, data, ...more };
}

test("an update that carries only attachments does not mark the message as edited", async () => {
  const h = await world();
  assert.equal(editedMs(h), undefined);
  assert.deepEqual(attachmentIds(h), ["FILE_A", "FILE_B"]);
  const before = raw(h).attachments![1];

  // What the server sends after a takedown or the cleanup took FILE_A
  await h.fire(update({ attachments: [file("FILE_B")] }));

  assert.equal(editedMs(h), undefined);
  assert.equal(h.client.messages.get(MSG)!.editedAt, undefined);
  // The list is rebuilt from the update, as `File` objects
  assert.deepEqual(attachmentIds(h), ["FILE_B"]);
  assert.equal(raw(h).attachments![0].constructor, before.constructor);
  assert.notEqual(raw(h).attachments![0], before);
  assert.equal(raw(h).content, "text");
  assert.deepEqual(h.emitted, ["messageUpdate"]);
});

test("an update that carries attachments and a forward does not mark the message as edited", async () => {
  const h = await world();

  await h.fire(
    update({
      attachments: [],
      forwarded: {
        message_id: "01K6S00000000000000000000C",
        channel_id: Z,
        author_id: OTHER,
        content: "forwarded text",
        attachments: [file("FILE_F")],
      },
    }),
  );

  assert.equal(editedMs(h), undefined);
  assert.deepEqual(attachmentIds(h), []);
  assert.deepEqual(
    raw(h).forwarded?.attachments?.map((attachment) => attachment.id),
    ["FILE_F"],
  );
});

test("an update that carries only attachments leaves an earlier edit time as it was", async () => {
  const h = await world({ edited: EARLIER });
  assert.equal(editedMs(h), Date.parse(EARLIER));

  await h.fire(update({ attachments: [file("FILE_B")] }));

  assert.equal(editedMs(h), Date.parse(EARLIER));
  assert.deepEqual(attachmentIds(h), ["FILE_B"]);
});

test("an update that carries edited marks the message as edited, at the server's time", async () => {
  const h = await world();

  await h.fire(update({ content: "new text", edited: EDITED }));

  assert.equal(editedMs(h), Date.parse(EDITED));
  assert.equal(raw(h).content, "new text");
  assert.deepEqual(attachmentIds(h), ["FILE_A", "FILE_B"]);
  assert.deepEqual(h.emitted, ["messageUpdate"]);
});

test("a later edit replaces an earlier edit time", async () => {
  const h = await world({ edited: EARLIER });

  await h.fire(update({ content: "new text", edited: EDITED }));

  assert.equal(editedMs(h), Date.parse(EDITED));
});

test("an edited that does not parse still marks the message as edited, with a real time", async () => {
  const h = await world();
  const start = Date.now();

  await h.fire(update({ content: "new text", edited: "not a time" }));

  const at = editedMs(h);
  assert.equal(typeof at, "number");
  assert.equal(Number.isNaN(at), false);
  assert.equal(at! >= start && at! <= Date.now(), true);
});

test("an update that carries content without edited changes the text and does not mark the message as edited", async () => {
  const h = await world();

  // No server route sends this; the rule is `edited`, not which field moved
  await h.fire(update({ content: "new text" }));

  assert.equal(raw(h).content, "new text");
  assert.equal(editedMs(h), undefined);
  assert.equal(h.client.messages.get(MSG)!.editedAt, undefined);
  assert.deepEqual(h.emitted, ["messageUpdate"]);
});

test("an edited of null is not an edit", async () => {
  const h = await world();

  await h.fire(update({ attachments: [file("FILE_B")], edited: null }));

  assert.equal(editedMs(h), undefined);
  assert.deepEqual(attachmentIds(h), ["FILE_B"]);
});

test("a pin, an unpin, cleared reactions, a flag and a thread id do not mark the message as edited", async () => {
  const h = await world();

  await h.fire(update({ pinned: true }));
  assert.equal(raw(h).pinned, true);
  assert.equal(editedMs(h), undefined);

  await h.fire(update({}, { clear: ["Pinned"] }));
  assert.equal(raw(h).pinned, false);
  assert.equal(editedMs(h), undefined);

  await h.fire(update({ reactions: {} }));
  assert.equal(raw(h).reactions?.size, 0);
  assert.equal(editedMs(h), undefined);

  await h.fire(update({ flags: 2 }));
  assert.equal(raw(h).flags, 2);
  assert.equal(editedMs(h), undefined);

  await h.fire(update({ thread_id: "01K6S00000000000000000000D" }));
  assert.equal(raw(h).threadId, "01K6S00000000000000000000D");
  assert.equal(editedMs(h), undefined);

  assert.equal(h.emitted.length, 5);
});

test("control: a row of a protected channel takes the pin only, with or without edited", async () => {
  const h = await world();

  await h.fire({
    type: "MessageUpdate",
    id: MSG_X,
    channel: X,
    data: { content: "server text", pinned: true, edited: EDITED },
  });

  assert.equal(raw(h, MSG_X).pinned, true);
  assert.equal(raw(h, MSG_X).content, undefined);
  assert.equal(editedMs(h, MSG_X), undefined);
  assert.deepEqual(h.emitted, ["messageUpdate"]);
});
