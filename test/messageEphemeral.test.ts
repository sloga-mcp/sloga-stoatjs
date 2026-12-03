/**
 * Disappearing direct messages (Slice 2): what stoat.js reads, sends and
 * advertises.
 *
 * - `Message.ephemeralExpiresAt` is when the server will delete the message,
 *   read from the wire `ephemeral.expires_at`. Only a string that parses
 *   gives a date. `new Date(null)` is 1970, so a missing, null, empty,
 *   malformed or non-string value is `undefined`, never a long-past time.
 * - It is read the same way from history, a single fetch, a `Message`
 *   event and the answer to a send.
 * - The wire `ephemeral` never sets the local `isEphemeral` marker of an
 *   interaction response.
 * - A `MessageUpdate` sets or moves it only when its `ephemeral.expires_at`
 *   parses; nothing in an update clears it.
 * - `Channel.sendMessage` sends a caller's `ephemeral: { ttl_s }` as given,
 *   sends no `ephemeral` when the caller gave none, and refuses (before any
 *   request) a timer whose `ttl_s` is not a positive integer.
 * - When the `Message` event stored the sent row first without `ephemeral`
 *   (an event server that predates the timer), the answer's deletion time
 *   fills the row, reactively. A time the row already has is never cleared
 *   or moved by the answer.
 * - `Client.ephemeralDmSupported()` is true only for
 *   `features.ephemeral_dm === true`.
 * - The server removes an expired message with an ordinary `MessageDelete`.
 *
 * Run from the package root:
 *
 *   node --test --conditions=browser test/messageEphemeral.test.ts
 *
 * To run the same cases against another `src/` tree, such as a known-bad
 * control, set `STOATJS_SRC` to its absolute path (see loadSrc.ts).
 */
import { createMemo, createRoot } from "solid-js";

import assert from "node:assert/strict";
import { test } from "node:test";

import { loadSrc } from "./loadSrc.ts";

type ClientModule = typeof import("../src/Client.ts");
type EventsModule = typeof import("../src/events/v1.ts");
type StoatClient = InstanceType<ClientModule["Client"]>;

const { Client } = await loadSrc<ClientModule>("Client.ts");
const { handleEvent } = await loadSrc<EventsModule>("events/v1.ts");

// Passing a configuration stops the constructor fetching `/` for one
function config(features: Record<string, unknown> = {}) {
  return {
    revolt: "test",
    features: {
      autumn: { enabled: false, url: "" },
      january: { enabled: false, url: "" },
      ...features,
    },
    ws: "ws://127.0.0.1:9",
    app: "",
    vapid: "",
    build: {},
  };
}

const ME = "01K8E000000000000000000001";
const OTHER = "01K8E000000000000000000002";
const DM = "01K8E000000000000000000003";
const MSG = "01K8E00000000000000000000A";
const MSG2 = "01K8E00000000000000000000B";

const ISO = "2026-12-02T10:16:00.000Z";
const INSTANT = Date.UTC(2026, 11, 2, 10, 16, 0, 0);
const LATER = "2026-12-02T11:00:00.000Z";

type ServerEvent = { type: string } & Record<string, unknown>;

type Request = { method: string; url: string; body: unknown };

type Harness = {
  client: StoatClient;
  /** Every request that reached `fetch`. */
  requests: Request[];
  /** The send data the E2EE adapter was handed, per DM send. */
  adapterSends: unknown[];
  /** Names of every event the client emitted after setup. */
  emitted: string[];
  fire: (event: ServerEvent) => Promise<void>;
  /** Answer every request from now on with `answer`. */
  serve: (answer: unknown) => void;
};

function noop(): void {}

/** A wire row of the DM, with `extra` laid over it. */
function wire(id = MSG, extra: Record<string, unknown> = {}) {
  return { _id: id, channel: DM, author: OTHER, content: "text", ...extra };
}

/**
 * An offline client holding one 1:1 DM with OTHER, whose E2EE adapter
 * leaves every send and every history fetch to the plaintext path.
 */
async function world(features: Record<string, unknown> = {}): Promise<Harness> {
  const requests: Request[] = [];
  let answer: unknown = [];
  globalThis.fetch = ((input: string | URL, init?: RequestInit) => {
    requests.push({
      method: String(init?.method ?? "GET").toUpperCase(),
      url: String(input),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return Promise.resolve(
      new Response(JSON.stringify(answer), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  }) as never;
  const data = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };

  const client = new Client(
    { autoReconnect: false, syncUnreads: false },
    config(features) as never,
  );

  const adapterSends: unknown[] = [];
  client.e2ee = {
    isEncryptedMessage: () => false,
    onChannelProtected: noop,
    onProtectedFlagStripped: noop,
    onProtectedMessage: noop,
    decryptProtectedHistory: noop,
    onEvent: noop,
    handleDirectMessageSend: (_channel: unknown, send: unknown) => {
      adapterSends.push(send);
      return Promise.resolve(null);
    },
    fetchLocalHistory: () => Promise.resolve(null),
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
      {
        _id: OTHER,
        username: "other",
        discriminator: "0002",
        relationship: "Friend",
        online: true,
      },
    ],
    servers: [],
    channels: [
      {
        _id: DM,
        channel_type: "DirectMessage",
        active: true,
        recipients: [ME, OTHER],
      },
    ],
    members: [],
    emojis: [],
  });
  client.user = client.users.get(ME);
  assert.equal(client.channels.get(DM)!.type, "DirectMessage");

  emitted.length = 0;
  return {
    client,
    requests,
    adapterSends,
    emitted,
    fire,
    serve: (next) => {
      answer = next;
    },
  };
}

/** Store a row as an answer from the server would, and read it back. */
async function stored(extra: Record<string, unknown>) {
  const h = await world();
  return h.client.messages.getOrCreate(MSG, wire(MSG, extra) as never);
}

function ms(date: Date | undefined): number | undefined {
  return date?.getTime();
}

function dm(h: Harness) {
  return h.client.channels.get(DM)!;
}

// ---------------------------------------------------------------- parsing

test("an ISO expires_at gives a Date of the same instant", async () => {
  const message = await stored({ ephemeral: { expires_at: ISO } });

  assert.equal(message.ephemeralExpiresAt instanceof Date, true);
  assert.equal(ms(message.ephemeralExpiresAt), INSTANT);
  assert.equal(message.ephemeralExpiresAt!.toISOString(), ISO);
});

test("an expires_at with an offset gives the same instant", async () => {
  const message = await stored({
    ephemeral: { expires_at: "2026-12-02T12:16:00+02:00" },
  });

  assert.equal(ms(message.ephemeralExpiresAt), INSTANT);
});

test("an ordinary message has no ephemeralExpiresAt", async () => {
  const message = await stored({});

  assert.equal(message.ephemeralExpiresAt, undefined);
});

test("ephemeral null gives undefined, not 1970", async () => {
  const message = await stored({ ephemeral: null });

  assert.equal(message.ephemeralExpiresAt, undefined);
});

test("expires_at null gives undefined, not 1970", async () => {
  const message = await stored({ ephemeral: { expires_at: null } });

  assert.equal(message.ephemeralExpiresAt, undefined);
});

test("an empty, missing or malformed expires_at gives undefined", async () => {
  for (const ephemeral of [
    {},
    { expires_at: "" },
    { expires_at: "garbage" },
    { expires_at: "2026-13-45T99:99:99Z" },
  ]) {
    const message = await stored({ ephemeral });
    assert.equal(
      message.ephemeralExpiresAt,
      undefined,
      `ephemeral: ${JSON.stringify(ephemeral)}`,
    );
  }
});

test("an expires_at that is not a string gives undefined", async () => {
  for (const expires_at of [0, INSTANT, true, {}, [ISO]]) {
    const message = await stored({ ephemeral: { expires_at } });
    assert.equal(
      message.ephemeralExpiresAt,
      undefined,
      `expires_at: ${JSON.stringify(expires_at)}`,
    );
  }
});

test("an ephemeral that is not an object gives undefined", async () => {
  for (const ephemeral of [ISO, 0, INSTANT, true, "", [ISO]]) {
    const message = await stored({ ephemeral });
    assert.equal(
      message.ephemeralExpiresAt,
      undefined,
      `ephemeral: ${JSON.stringify(ephemeral)}`,
    );
  }
});

test("the wire ephemeral never sets the local interaction marker", async () => {
  for (const ephemeral of [{ expires_at: ISO }, true, null]) {
    const message = await stored({ ephemeral });
    assert.equal(message.isEphemeral, false, JSON.stringify(ephemeral));
  }
});

test("the other fields read the same with and without ephemeral", async () => {
  for (const extra of [
    {},
    { ephemeral: { expires_at: ISO } },
    { ephemeral: null },
    { ephemeral: { expires_at: "garbage" } },
  ]) {
    const message = await stored(extra);

    assert.equal(message.id, MSG);
    assert.equal(message.channelId, DM);
    assert.equal(message.authorId, OTHER);
    assert.equal(message.content, "text");
    assert.equal(message.editedAt, undefined);
  }
});

// ------------------------------------------------------------------ paths

test("history carries ephemeralExpiresAt", async () => {
  const h = await world();
  h.serve([wire(MSG, { ephemeral: { expires_at: ISO } }), wire(MSG2)]);

  const rows = await dm(h).fetchMessages();

  assert.deepEqual(
    rows.map((row) => [row.id, ms(row.ephemeralExpiresAt)]),
    [
      [MSG, INSTANT],
      [MSG2, undefined],
    ],
  );
  assert.equal(h.requests[0].method, "GET");
});

test("a single fetch carries ephemeralExpiresAt", async () => {
  const h = await world();
  h.serve(wire(MSG, { ephemeral: { expires_at: ISO } }));

  const row = await dm(h).fetchMessage(MSG);

  assert.equal(ms(row.ephemeralExpiresAt), INSTANT);
});

test("a Message event carries ephemeralExpiresAt", async () => {
  const h = await world();

  await h.fire({
    type: "Message",
    ...wire(MSG, { ephemeral: { expires_at: ISO } }),
  });
  await h.fire({ type: "Message", ...wire(MSG2, { ephemeral: null }) });

  assert.equal(ms(h.client.messages.get(MSG)!.ephemeralExpiresAt), INSTANT);
  assert.equal(h.client.messages.get(MSG2)!.ephemeralExpiresAt, undefined);
  assert.deepEqual(h.emitted, ["messageCreate", "messageCreate"]);
});

test("the answer to a send carries ephemeralExpiresAt", async () => {
  const h = await world();
  h.serve(wire(MSG, { author: ME, ephemeral: { expires_at: ISO } }));

  const sent = await dm(h).sendMessage({
    content: "text",
    ephemeral: { ttl_s: 60 },
  });

  assert.equal(ms(sent.ephemeralExpiresAt), INSTANT);
});

test("an answer to a timed send without ephemeral reads as undefined", async () => {
  // The app treats this as an old server and deletes the message: the
  // library must not make up a time
  const h = await world();
  h.serve(wire(MSG, { author: ME }));

  const sent = await dm(h).sendMessage({
    content: "text",
    ephemeral: { ttl_s: 60 },
  });

  assert.equal(sent.ephemeralExpiresAt, undefined);
});

// ------------------------------------------- event first, then the answer

/** The `Message` event of our own send, as the event server relays it. */
function ownEvent(extra: Record<string, unknown> = {}): ServerEvent {
  return { type: "Message", ...wire(MSG, { author: ME, ...extra }) };
}

test("an event without ephemeral before the answer: the answer's time fills the row", async () => {
  const h = await world();
  await h.fire(ownEvent());
  const cached = h.client.messages.get(MSG)!;
  assert.equal(cached.ephemeralExpiresAt, undefined);

  // A tracked read of the row: it sees the fill only if the fill goes
  // through the store
  const tracked = createRoot((dispose) => {
    const seen = createMemo(() => ms(cached.ephemeralExpiresAt));
    return { read: () => seen(), dispose };
  });
  assert.equal(tracked.read(), undefined);

  h.serve(wire(MSG, { author: ME, ephemeral: { expires_at: ISO } }));
  const sent = await dm(h).sendMessage({
    content: "text",
    ephemeral: { ttl_s: 60 },
  });

  // The same row the event stored, now with the deadline
  assert.equal(sent, cached);
  assert.equal(sent.ephemeralExpiresAt instanceof Date, true);
  assert.equal(ms(sent.ephemeralExpiresAt), INSTANT);
  assert.equal(tracked.read(), INSTANT);
  tracked.dispose();

  // Only the event emitted a create; the rest of the row is the event's
  assert.deepEqual(h.emitted, ["messageCreate"]);
  assert.equal(h.client.messages.get(MSG)!.content, "text");
});

test("an event with ephemeral null before the answer: the answer's time fills the row", async () => {
  const h = await world();
  await h.fire(ownEvent({ ephemeral: null }));

  h.serve(wire(MSG, { author: ME, ephemeral: { expires_at: ISO } }));
  const sent = await dm(h).sendMessage({
    content: "text",
    ephemeral: { ttl_s: 60 },
  });

  assert.equal(ms(sent.ephemeralExpiresAt), INSTANT);
});

test("the answer before the event: the answer's time stays, the event changes nothing", async () => {
  const h = await world();
  h.serve(wire(MSG, { author: ME, ephemeral: { expires_at: ISO } }));

  const sent = await dm(h).sendMessage({
    content: "text",
    ephemeral: { ttl_s: 60 },
  });
  assert.equal(ms(sent.ephemeralExpiresAt), INSTANT);

  await h.fire(ownEvent());
  await h.fire(ownEvent({ ephemeral: { expires_at: LATER } }));

  assert.equal(h.client.messages.get(MSG), sent);
  assert.equal(ms(sent.ephemeralExpiresAt), INSTANT);
  assert.deepEqual(h.emitted, ["messageCreate"]);
});

test("no ephemeral in the event or the answer: the row stays without one", async () => {
  for (const eventFirst of [true, false]) {
    const h = await world();
    if (eventFirst) await h.fire(ownEvent());
    h.serve(wire(MSG, { author: ME }));

    const sent = await dm(h).sendMessage({ content: "text" });

    assert.equal(sent.ephemeralExpiresAt, undefined, `event ${eventFirst}`);
    assert.equal(
      "ephemeralExpiresAt" in h.client.messages.getUnderlyingObject(MSG),
      false,
      `event ${eventFirst}`,
    );
  }
});

test("an answer with a null or malformed ephemeral adds nothing to the event's row", async () => {
  for (const ephemeral of [
    null,
    {},
    { expires_at: null },
    { expires_at: "" },
    { expires_at: "garbage" },
    { expires_at: 0 },
    "garbage",
  ]) {
    const h = await world();
    await h.fire(ownEvent());
    h.serve(wire(MSG, { author: ME, ephemeral }));

    const sent = await dm(h).sendMessage({
      content: "text",
      ephemeral: { ttl_s: 60 },
    });

    assert.equal(sent.ephemeralExpiresAt, undefined, JSON.stringify(ephemeral));
    assert.equal(
      "ephemeralExpiresAt" in h.client.messages.getUnderlyingObject(MSG),
      false,
      JSON.stringify(ephemeral),
    );
  }
});

test("a time the event's row already has is neither moved nor cleared by the answer", async () => {
  for (const ephemeral of [
    { expires_at: LATER },
    undefined,
    null,
    { expires_at: null },
    { expires_at: "garbage" },
  ]) {
    const h = await world();
    await h.fire(ownEvent({ ephemeral: { expires_at: ISO } }));
    h.serve(
      wire(MSG, {
        author: ME,
        ...(ephemeral !== undefined && { ephemeral }),
      }),
    );

    const sent = await dm(h).sendMessage({
      content: "text",
      ephemeral: { ttl_s: 60 },
    });

    assert.equal(
      ms(sent.ephemeralExpiresAt),
      INSTANT,
      JSON.stringify(ephemeral),
    );
  }
});

// ---------------------------------------------------------------- updates

function update(data: unknown, more: Record<string, unknown> = {}) {
  return { type: "MessageUpdate", id: MSG, channel: DM, data, ...more };
}

async function timed(): Promise<Harness> {
  const h = await world();
  h.client.messages.getOrCreate(
    MSG,
    wire(MSG, { ephemeral: { expires_at: ISO } }) as never,
  );
  h.client.messages.getOrCreate(MSG2, wire(MSG2) as never);
  assert.equal(ms(h.client.messages.get(MSG)!.ephemeralExpiresAt), INSTANT);
  return h;
}

function expiry(h: Harness, id = MSG): number | undefined {
  return ms(h.client.messages.get(id)!.ephemeralExpiresAt);
}

test("an edit, a pin, cleared reactions and attachments leave ephemeralExpiresAt as it was", async () => {
  const h = await timed();

  await h.fire(update({ content: "new text", edited: LATER }));
  assert.equal(h.client.messages.get(MSG)!.content, "new text");
  assert.equal(expiry(h), INSTANT);

  await h.fire(update({ pinned: true }));
  assert.equal(expiry(h), INSTANT);

  await h.fire(update({}, { clear: ["Pinned"] }));
  assert.equal(expiry(h), INSTANT);

  await h.fire(update({ reactions: {} }));
  assert.equal(expiry(h), INSTANT);

  await h.fire(update({ attachments: [] }));
  assert.equal(expiry(h), INSTANT);

  assert.deepEqual(h.emitted, Array(5).fill("messageUpdate"));
});

test("an update with a null or malformed ephemeral does not clear it", async () => {
  const h = await timed();

  for (const ephemeral of [
    null,
    {},
    { expires_at: null },
    { expires_at: "" },
    { expires_at: "garbage" },
    { expires_at: 0 },
    "garbage",
  ]) {
    await h.fire(update({ ephemeral }));
    assert.equal(expiry(h), INSTANT, JSON.stringify(ephemeral));
  }
});

test("an update whose expires_at parses moves it", async () => {
  const h = await timed();

  await h.fire(update({ ephemeral: { expires_at: LATER } }));

  assert.equal(expiry(h), Date.parse(LATER));
});

test("an update whose expires_at parses sets it on a row without one", async () => {
  const h = await timed();

  await h.fire({
    type: "MessageUpdate",
    id: MSG2,
    channel: DM,
    data: { ephemeral: { expires_at: LATER } },
  });

  assert.equal(expiry(h, MSG2), Date.parse(LATER));
});

test("an update without ephemeral does not add one to an ordinary row", async () => {
  const h = await timed();

  await h.fire({
    type: "MessageUpdate",
    id: MSG2,
    channel: DM,
    data: { content: "new text", edited: LATER, ephemeral: null },
  });

  assert.equal(expiry(h, MSG2), undefined);
  assert.equal(
    "ephemeralExpiresAt" in h.client.messages.getUnderlyingObject(MSG2),
    false,
  );
});

// ------------------------------------------------------------------- send

test("a send passes the caller's ephemeral through unchanged", async () => {
  const h = await world();
  h.serve(wire(MSG, { author: ME }));
  const ephemeral = { ttl_s: 30 };

  await dm(h).sendMessage({ content: "text", ephemeral });

  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].method, "POST");
  assert.match(h.requests[0].url, new RegExp(`/channels/${DM}/messages`));
  assert.deepEqual(h.requests[0].body, {
    content: "text",
    ephemeral: { ttl_s: 30 },
  });
  // The adapter saw the same object, and nothing rewrote it
  assert.equal(h.adapterSends.length, 1);
  assert.equal(
    (h.adapterSends[0] as { ephemeral?: unknown }).ephemeral,
    ephemeral,
  );
  assert.deepEqual(ephemeral, { ttl_s: 30 });
});

test("the range is the server's: any positive integer goes out as given", async () => {
  for (const ttl_s of [1, 5, 3600, 3601, 86_400]) {
    const h = await world();
    h.serve(wire(MSG, { author: ME }));

    await dm(h).sendMessage({ content: "text", ephemeral: { ttl_s } });

    assert.deepEqual(
      (h.requests[0].body as { ephemeral?: unknown }).ephemeral,
      { ttl_s },
    );
  }
});

test("a send without ephemeral sends none", async () => {
  const h = await world();
  h.serve(wire(MSG, { author: ME }));

  await dm(h).sendMessage({ content: "text" });
  await dm(h).sendMessage("plain");

  assert.equal(h.requests.length, 2);
  for (const request of h.requests) {
    assert.equal(
      Object.hasOwn(request.body as object, "ephemeral"),
      false,
      JSON.stringify(request.body),
    );
  }
});

test("a timer whose ttl_s is not a positive integer is refused before any request", async () => {
  for (const ephemeral of [
    { ttl_s: 0 },
    { ttl_s: -5 },
    { ttl_s: 1.5 },
    { ttl_s: Number.NaN },
    { ttl_s: Number.POSITIVE_INFINITY },
    { ttl_s: 2 ** 53 },
    { ttl_s: "30" },
    { ttl_s: null },
    {},
    null,
    30,
  ]) {
    const h = await world();
    h.serve(wire(MSG, { author: ME }));

    await assert.rejects(
      dm(h).sendMessage({ content: "text", ephemeral } as never),
      TypeError,
      JSON.stringify(ephemeral),
    );
    assert.equal(h.requests.length, 0, JSON.stringify(ephemeral));
    assert.equal(h.adapterSends.length, 0, JSON.stringify(ephemeral));
  }
});

test("a reply passes the caller's ephemeral through", async () => {
  const h = await world();
  h.serve(wire(MSG2, { author: ME }));
  const target = h.client.messages.getOrCreate(MSG, wire(MSG) as never);

  await target.reply({ content: "re", ephemeral: { ttl_s: 45 } }, false);

  assert.deepEqual(h.requests[0].body, {
    content: "re",
    ephemeral: { ttl_s: 45 },
    replies: [{ id: MSG, mention: false }],
  });
});

// --------------------------------------------------------------- accessor

test("ephemeralDmSupported is true only for features.ephemeral_dm === true", async () => {
  assert.equal(
    (await world({ ephemeral_dm: true })).client.ephemeralDmSupported(),
    true,
  );
  for (const value of [false, "true", 1, null, {}]) {
    assert.equal(
      (await world({ ephemeral_dm: value })).client.ephemeralDmSupported(),
      false,
      JSON.stringify(value),
    );
  }
  assert.equal((await world()).client.ephemeralDmSupported(), false);
});

test("ephemeralDmSupported is false with no configuration or no features", async () => {
  const h = await world({ ephemeral_dm: true });

  h.client.configuration = undefined;
  assert.equal(h.client.ephemeralDmSupported(), false);

  h.client.configuration = { revolt: "test" } as never;
  assert.equal(h.client.ephemeralDmSupported(), false);
});

// ----------------------------------------------------------------- delete

test("an ordinary MessageDelete removes an expired message", async () => {
  const h = await timed();

  await h.fire({ type: "MessageDelete", id: MSG, channel: DM });

  assert.equal(h.client.messages.has(MSG), false);
  assert.equal(h.client.messages.has(MSG2), true);
  assert.deepEqual(h.emitted, ["messageDeleteId", "messageDelete"]);
});
