/**
 * Guest access settings on Server (slice G4, lane S-server).
 *
 * The getters `allowGuests`, `guestVoiceChannelId` and `guestVoiceChannel`,
 * and what `Server.edit` sends and applies for the guest fields:
 * - only a real `allow_guests: true` reads as on;
 * - `edit` sends the body as given;
 * - the edit reply is the whole server, and the backend leaves
 *   `allow_guests` out of it whenever guests are off, so a reply without the
 *   key turns `allowGuests` off, whatever the edit changed.
 *
 * Run from the stoat.js package root:
 *
 *   node --test --conditions=browser test/guestServer.test.ts
 *
 * Set `STOATJS_SRC` to another `src/` tree for a known-bad control.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { loadSrc } from "./loadSrc.ts";

type ClientModule = typeof import("../src/Client.ts");
type EventsModule = typeof import("../src/events/v1.ts");
type StoatClient = InstanceType<ClientModule["Client"]>;
type StoatServer = NonNullable<ReturnType<StoatClient["servers"]["get"]>>;

const { Client } = await loadSrc<ClientModule>("Client.ts");
const { handleEvent } = await loadSrc<EventsModule>("events/v1.ts");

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

const ME = "01K6G000000000000000000001";
const GUESTS = "01K6G000000000000000000002"; // server with guests on
const PLAIN = "01K6G000000000000000000003"; // server without the keys
const DANGLING = "01K6G000000000000000000004"; // points at an unknown channel
const VOICE = "01K6G000000000000000000005";
const TEXT = "01K6G000000000000000000006";
const PLAIN_CH = "01K6G000000000000000000007";
const MISSING_CH = "01K6G000000000000000000008";
const JUNK = "01K6G000000000000000000009"; // allow_guests is not a boolean

type Call = { method: string; url: string; body: unknown };

function noop(): void {}

/**
 * The GUESTS server as the backend serializes it. `allow_guests` is written
 * only when true, so a server with guests off has no such key: pass nothing
 * for that shape, never `allow_guests: false`.
 */
function guestsReply(extra: Record<string, unknown> = {}) {
  return {
    _id: GUESTS,
    owner: ME,
    name: GUESTS,
    channels: [VOICE, TEXT],
    default_permissions: 0,
    ...extra,
  };
}

async function setup(reply?: () => unknown) {
  const calls: Call[] = [];
  globalThis.fetch = ((url: unknown, init?: RequestInit) => {
    calls.push({
      method: String(init?.method ?? "GET").toUpperCase(),
      url: String(url),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (!reply) return new Promise<never>(noop);
    return Promise.resolve(
      new Response(JSON.stringify(reply()), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  }) as never;

  const client: StoatClient = new Client(
    { autoReconnect: false },
    CONFIG as never,
  );

  const seed = (id: string, channels: string[], extra = {}) => ({
    _id: id,
    owner: ME,
    name: id,
    channels,
    roles: {},
    default_permissions: 0,
    ...extra,
  });

  await handleEvent(
    client,
    {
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
      servers: [
        seed(GUESTS, [VOICE, TEXT], {
          allow_guests: true,
          guest_voice_channel: VOICE,
        }),
        seed(PLAIN, [PLAIN_CH]),
        seed(DANGLING, [], {
          allow_guests: true,
          guest_voice_channel: MISSING_CH,
        }),
        seed(JUNK, [], { allow_guests: "yes" }),
      ],
      channels: [
        {
          _id: VOICE,
          channel_type: "TextChannel",
          server: GUESTS,
          name: "lobby",
          voice: { max_users: null },
        },
        { _id: TEXT, channel_type: "TextChannel", server: GUESTS, name: "t" },
        {
          _id: PLAIN_CH,
          channel_type: "TextChannel",
          server: PLAIN,
          name: "p",
        },
      ],
      members: [],
      emojis: [],
    } as never,
    noop as never,
  );

  // Hydration drops a misspelled key with only a console.debug, so check the
  // seed landed before any case relies on it
  for (const id of [GUESTS, PLAIN, DANGLING, JUNK]) {
    assert.ok(client.servers.has(id), `server ${id} seeded`);
    assert.equal(client.servers.get(id)?.name, id);
  }
  for (const id of [VOICE, TEXT, PLAIN_CH]) {
    assert.ok(client.channels.has(id), `channel ${id} seeded`);
  }
  assert.equal(client.channels.has(MISSING_CH), false);

  const serverOf = (id: string): StoatServer => {
    const server = client.servers.get(id);
    assert.ok(server, `server ${id} in the cache`);
    return server;
  };

  return { client, calls, serverOf };
}

test("1 a server with allow_guests and guest_voice_channel reports them, with the channel resolved", async () => {
  const { client, serverOf } = await setup();
  const server = serverOf(GUESTS);
  assert.strictEqual(server.allowGuests, true);
  assert.strictEqual(server.guestVoiceChannelId, VOICE);
  assert.ok(server.guestVoiceChannel, "channel resolved");
  assert.strictEqual(server.guestVoiceChannel, client.channels.get(VOICE));
  assert.strictEqual(server.guestVoiceChannel.id, VOICE);
  assert.strictEqual(server.guestVoiceChannel.serverId, GUESTS);
});

test("2 a server without the keys reports false, undefined, undefined", async () => {
  const { serverOf } = await setup();
  const server = serverOf(PLAIN);
  assert.strictEqual(server.allowGuests, false);
  assert.strictEqual(server.guestVoiceChannelId, undefined);
  assert.strictEqual(server.guestVoiceChannel, undefined);
});

test("3 an id that is not in the channel cache is reported but resolves to no channel", async () => {
  const { serverOf } = await setup();
  const server = serverOf(DANGLING);
  assert.strictEqual(server.allowGuests, true);
  assert.strictEqual(server.guestVoiceChannelId, MISSING_CH);
  assert.strictEqual(server.guestVoiceChannel, undefined);
});

test("4 allow_guests that is not a real true reads as off", async () => {
  const { serverOf } = await setup();
  assert.strictEqual(serverOf(JUNK).allowGuests, false);
});

test("5 a Server instance whose row is gone reports guests off", async () => {
  const { client, serverOf } = await setup();
  const held = serverOf(GUESTS);
  assert.strictEqual(held.allowGuests, true);
  await handleEvent(
    client,
    { type: "ServerDelete", id: GUESTS } as never,
    noop as never,
  );
  assert.equal(client.servers.has(GUESTS), false);
  // The row is now an empty object: allowGuests is undefined underneath
  assert.strictEqual(held.allowGuests, false);
  assert.strictEqual(held.guestVoiceChannelId, undefined);
  assert.strictEqual(held.guestVoiceChannel, undefined);
});

test("6 edit sends allow_guests and guest_voice_channel as given and applies the reply", async () => {
  const { client, calls, serverOf } = await setup(() => ({
    _id: PLAIN,
    owner: ME,
    name: PLAIN,
    channels: [PLAIN_CH],
    default_permissions: 0,
    allow_guests: true,
    guest_voice_channel: PLAIN_CH,
  }));
  const server = serverOf(PLAIN);
  await server.edit({ allow_guests: true, guest_voice_channel: PLAIN_CH });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "PATCH");
  assert.ok(
    calls[0].url.split("?")[0].endsWith(`/servers/${PLAIN}`),
    calls[0].url,
  );
  assert.deepEqual(calls[0].body, {
    allow_guests: true,
    guest_voice_channel: PLAIN_CH,
  });

  assert.strictEqual(server.allowGuests, true);
  assert.strictEqual(server.guestVoiceChannelId, PLAIN_CH);
  assert.strictEqual(server.guestVoiceChannel, client.channels.get(PLAIN_CH));
});

test("7 edit sends remove GuestVoiceChannel as given; the reply alone does not clear the cached id", async () => {
  // The reply to a remove has no guest_voice_channel key at all. Guests are
  // still on, so allow_guests is in it
  const { calls, serverOf } = await setup(() =>
    guestsReply({ allow_guests: true }),
  );
  const server = serverOf(GUESTS);
  await server.edit({ remove: ["GuestVoiceChannel"] });

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, { remove: ["GuestVoiceChannel"] });

  // What edit does today for every removable field: nothing until the
  // ServerUpdate event with `clear` arrives
  assert.strictEqual(server.guestVoiceChannelId, VOICE);
  assert.strictEqual(server.allowGuests, true);
});

test("8 edit turning guests off: the reply has no allow_guests key, and allowGuests goes off", async () => {
  // The only shape the backend can answer with once guests are off
  const reply = guestsReply();
  assert.equal("allow_guests" in reply, false);

  const { calls, serverOf } = await setup(() => reply);
  const server = serverOf(GUESTS);
  assert.strictEqual(server.allowGuests, true);

  await server.edit({ allow_guests: false });

  assert.deepEqual(calls[0].body, { allow_guests: false });
  assert.strictEqual(server.allowGuests, false);
});

test("9 an edit that does not mention allow_guests still takes guests off when the full reply has no key", async () => {
  // Guests were turned off elsewhere and the ServerUpdate has not been seen.
  // The reply to a rename is the whole server as it is now: no key, so off
  const reply = guestsReply({ name: "renamed" });
  assert.equal("allow_guests" in reply, false);

  const { calls, serverOf } = await setup(() => reply);
  const server = serverOf(GUESTS);
  assert.strictEqual(server.allowGuests, true);

  await server.edit({ name: "renamed" });

  assert.deepEqual(calls[0].body, { name: "renamed" });
  // The rest of the reply is applied as before
  assert.strictEqual(server.name, "renamed");
  assert.strictEqual(server.allowGuests, false);
  // Not touched: an absent guest_voice_channel waits for the event (case 7)
  assert.strictEqual(server.guestVoiceChannelId, VOICE);
});

test("10 an edit that does not mention allow_guests keeps guests on when the reply says true", async () => {
  const { serverOf } = await setup(() =>
    guestsReply({
      name: "renamed",
      allow_guests: true,
      guest_voice_channel: VOICE,
    }),
  );
  const server = serverOf(GUESTS);

  await server.edit({ name: "renamed" });

  assert.strictEqual(server.name, "renamed");
  assert.strictEqual(server.allowGuests, true);
  assert.strictEqual(server.guestVoiceChannelId, VOICE);
});

test("11 an edit reply whose allow_guests is not a real true turns guests off", async () => {
  for (const junk of ["yes", 1, null, "true"]) {
    const { serverOf } = await setup(() => guestsReply({ allow_guests: junk }));
    const server = serverOf(GUESTS);
    assert.strictEqual(server.allowGuests, true);

    await server.edit({ allow_guests: true });

    assert.strictEqual(server.allowGuests, false, JSON.stringify(junk));
  }
});
