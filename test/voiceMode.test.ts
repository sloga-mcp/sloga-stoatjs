/**
 * The voice channel encryption mode (`voice.e2ee_mode`) and the per-channel
 * guest toggle (`voice.allow_guests`).
 *
 * - A channel object without the keys reads `Automatic` and no guests, which
 *   is what every channel was before the setting existed.
 * - Only the three exact mode strings count; anything else is `Automatic`.
 * - `allow_guests` counts only as a literal `true` beside `Open`.
 * - The server sends the whole `voice` object every time, so an update
 *   replaces the stored one; an update without `voice` leaves it alone.
 * - `Channel.edit` and `Server.createChannel` send `voice` and `end_call` as
 *   given, with no key added, dropped or renamed.
 *
 * The request cases read the body off `fetch`, below the typed client, so a
 * key it dropped on the way would fail here.
 *
 * Run from the package root:
 *
 *   node --test --conditions=browser test/voiceMode.test.ts
 *
 * To run the same cases against another `src/` tree, such as a known-bad
 * control, set `STOATJS_SRC` to its absolute path (see loadSrc.ts).
 */
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { loadSrc } from "./loadSrc.ts";

type ClientModule = typeof import("../src/Client.ts");
type EventsModule = typeof import("../src/events/v1.ts");
type HydrationModule = typeof import("../src/hydration/channel.ts");
type StoatClient = InstanceType<ClientModule["Client"]>;

const { Client } = await loadSrc<ClientModule>("Client.ts");
const { handleEvent } = await loadSrc<EventsModule>("events/v1.ts");
const { parseVoiceE2eeMode } = await loadSrc<HydrationModule>(
  "hydration/channel.ts",
);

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

const BASE = "http://127.0.0.1:9/api";

const ME = "01K6R000000000000000000001";
const SERVER = "01K6R000000000000000000003";
const CH = "01K6R000000000000000000004";
const NEW_CH = "01K6R000000000000000000005";
const GROUP = "01K6R000000000000000000006";

type Call = { method: string; path: string; body: string | undefined };

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function noop(): void {}

function voiceChannel(voice: unknown, id = CH) {
  return {
    _id: id,
    channel_type: "TextChannel",
    server: SERVER,
    name: "voice",
    ...(voice === undefined ? {} : { voice }),
  };
}

/**
 * A fresh offline client whose `fetch` records every request and answers it
 * with `status` and `payload`.
 */
function setup(status = 200, payload: unknown = {}) {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    calls.push({
      method: String(init?.method ?? "GET").toUpperCase(),
      path: new URL(String(input)).pathname,
      body: init?.body as string | undefined,
    });
    return new Response(JSON.stringify(payload), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }) as never;

  const client: StoatClient = new Client(
    { autoReconnect: false, baseURL: BASE },
    CONFIG as never,
  );
  client.user = client.users.getOrCreate(ME, {
    _id: ME,
    username: "me",
    discriminator: "0001",
    relationship: "User",
    online: true,
  } as never);

  return {
    client,
    calls,
    add: (voice: unknown, id = CH) =>
      client.channels.getOrCreate(id, voiceChannel(voice, id) as never),
    fire: (event: Record<string, unknown>) =>
      handleEvent(client, event as never, noop as never),
  };
}

/** Await `promise` and return what it rejected with, or fail. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  let thrown: { value: unknown } | undefined;
  try {
    await promise;
  } catch (error) {
    thrown = { value: error };
  }
  assert.ok(thrown, "expected a rejection");
  return thrown.value;
}

test("parseVoiceE2eeMode: only the three exact strings count", () => {
  assert.equal(parseVoiceE2eeMode("Automatic"), "Automatic");
  assert.equal(parseVoiceE2eeMode("Open"), "Open");
  assert.equal(parseVoiceE2eeMode("EncryptedOnly"), "EncryptedOnly");
  for (const raw of [
    undefined,
    null,
    "",
    "open",
    "OPEN",
    "encrypted_only",
    "Encrypted only",
    "Mandatory",
    true,
    1,
    {},
    ["Open"],
  ]) {
    assert.equal(parseVoiceE2eeMode(raw), "Automatic", JSON.stringify(raw));
  }
});

test("a voice object without the new keys reads Automatic and no guests", () => {
  const h = setup();
  const plain = h.add({});
  assert.equal(plain.isVoice, true);
  assert.equal(plain.voiceE2eeMode, "Automatic");
  assert.equal(plain.voiceAllowGuests, false);
  assert.equal(plain.voiceMaxUsers, undefined);

  const limited = h.add({ max_users: 5 }, NEW_CH);
  assert.equal(limited.voiceE2eeMode, "Automatic");
  assert.equal(limited.voiceAllowGuests, false);
  assert.equal(limited.voiceMaxUsers, 5);
});

test("a channel with no voice object is not a voice channel and reads the defaults", () => {
  const h = setup();
  const text = h.add(undefined);
  assert.equal(text.isVoice, false);
  assert.equal(text.voiceE2eeMode, "Automatic");
  assert.equal(text.voiceAllowGuests, false);
  assert.equal(text.voiceMaxUsers, undefined);
});

test("each mode is read off the wire", () => {
  for (const mode of ["Automatic", "Open", "EncryptedOnly"] as const) {
    const h = setup();
    const channel = h.add({ e2ee_mode: mode, max_users: 9 });
    assert.equal(channel.voiceE2eeMode, mode);
    assert.equal(channel.voiceMaxUsers, 9);
    assert.equal(channel.isVoice, true);
  }
});

test("an unknown mode is Automatic, never a lock, and is flagged as unknown", () => {
  const h = setup();
  for (const [i, raw] of ["Strict", "encryptedonly", 7, true].entries()) {
    const channel = h.add({ e2ee_mode: raw }, `${CH}${i}`);
    assert.equal(channel.voiceE2eeMode, "Automatic", JSON.stringify(raw));
    assert.equal(channel.voiceE2eeModeUnknown, true, JSON.stringify(raw));
  }
});

test("a known or missing mode is not flagged as unknown", () => {
  const h = setup();
  const cases = [
    {},
    { e2ee_mode: null },
    { e2ee_mode: "Automatic" },
    { e2ee_mode: "Open" },
    { e2ee_mode: "EncryptedOnly" },
  ];
  for (const [i, voice] of cases.entries()) {
    const channel = h.add(voice, `${CH}${i}`);
    assert.equal(channel.voiceE2eeModeUnknown, false, JSON.stringify(voice));
  }
  assert.equal(h.add(undefined, NEW_CH).voiceE2eeModeUnknown, false);
});

test("allow_guests counts only as a literal true on an Open channel", () => {
  const h = setup();
  const cases: [unknown, boolean][] = [
    [{ e2ee_mode: "Open", allow_guests: true }, true],
    [{ e2ee_mode: "Open", allow_guests: false }, false],
    [{ e2ee_mode: "Open" }, false],
    [{ e2ee_mode: "Open", allow_guests: "true" }, false],
    [{ e2ee_mode: "Open", allow_guests: 1 }, false],
    [{ e2ee_mode: "EncryptedOnly", allow_guests: true }, false],
    [{ e2ee_mode: "Automatic", allow_guests: true }, false],
    [{ allow_guests: true }, false],
    [{ e2ee_mode: "Nope", allow_guests: true }, false],
  ];
  for (const [i, [voice, expected]] of cases.entries()) {
    const channel = h.add(voice, `${CH}${i}`);
    assert.equal(channel.voiceAllowGuests, expected, JSON.stringify(voice));
  }
});

test("a disabled voice object is still no voice channel, whatever its mode", () => {
  const h = setup();
  const channel = h.add({
    disabled: true,
    e2ee_mode: "EncryptedOnly",
    allow_guests: true,
  });
  assert.equal(channel.isVoice, false);
  assert.equal(channel.voiceE2eeMode, "Automatic");
  assert.equal(channel.voiceAllowGuests, false);
});

test("a group's voice object reads the same way and is not given a mode", () => {
  const h = setup();
  const group = h.client.channels.getOrCreate(GROUP, {
    _id: GROUP,
    channel_type: "Group",
    name: "group",
    owner: ME,
    recipients: [ME],
    voice: {},
  } as never);
  assert.equal(group.isVoice, true);
  assert.equal(group.voiceE2eeMode, "Automatic");
  assert.equal(group.voiceAllowGuests, false);
});

test("ChannelUpdate with a voice object replaces the stored mode and toggle", async () => {
  const h = setup();
  const channel = h.add({ max_users: 4 });

  await h.fire({
    type: "ChannelUpdate",
    id: CH,
    data: { voice: { max_users: 4, e2ee_mode: "Open", allow_guests: true } },
    clear: [],
  });
  assert.equal(channel.voiceE2eeMode, "Open");
  assert.equal(channel.voiceAllowGuests, true);
  assert.equal(channel.voiceMaxUsers, 4);

  await h.fire({
    type: "ChannelUpdate",
    id: CH,
    data: { voice: { max_users: 4, e2ee_mode: "EncryptedOnly" } },
    clear: [],
  });
  assert.equal(channel.voiceE2eeMode, "EncryptedOnly");
  assert.equal(channel.voiceAllowGuests, false);

  // The whole object is sent every time: a voice object without the keys
  // means the channel is back on the defaults.
  await h.fire({
    type: "ChannelUpdate",
    id: CH,
    data: { voice: { max_users: 4 } },
    clear: [],
  });
  assert.equal(channel.voiceE2eeMode, "Automatic");
  assert.equal(channel.voiceAllowGuests, false);
  assert.equal(channel.isVoice, true);
});

test("ChannelUpdate without voice leaves the mode and toggle alone", async () => {
  const h = setup();
  const channel = h.add({
    e2ee_mode: "Open",
    allow_guests: true,
    max_users: 3,
  });

  await h.fire({
    type: "ChannelUpdate",
    id: CH,
    data: { name: "renamed" },
    clear: [],
  });

  assert.equal(channel.name, "renamed");
  assert.equal(channel.voiceE2eeMode, "Open");
  assert.equal(channel.voiceAllowGuests, true);
  assert.equal(channel.voiceMaxUsers, 3);
});

test("edit sends voice and end_call exactly as given and applies the reply", async () => {
  const h = setup(
    200,
    voiceChannel({ max_users: 6, e2ee_mode: "EncryptedOnly" }),
  );
  const channel = h.add({ max_users: 6 });

  await channel.edit({
    voice: { max_users: 6, e2ee_mode: "EncryptedOnly" },
    end_call: true,
  });

  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].method, "PATCH");
  assert.equal(h.calls[0].path, `/api/channels/${CH}`);
  assert.equal(
    h.calls[0].body,
    '{"voice":{"max_users":6,"e2ee_mode":"EncryptedOnly"},"end_call":true}',
  );
  assert.equal(channel.voiceE2eeMode, "EncryptedOnly");
  assert.equal(channel.voiceMaxUsers, 6);
});

test("edit with only the changed voice key sends nothing else", async () => {
  const h = setup(200, voiceChannel({ e2ee_mode: "Open", allow_guests: true }));
  const channel = h.add({ e2ee_mode: "Open" });

  await channel.edit({ voice: { allow_guests: true } });

  assert.equal(h.calls[0].body, '{"voice":{"allow_guests":true}}');
  assert.equal(channel.voiceAllowGuests, true);
});

test("an edit that does not mention voice sends no voice key", async () => {
  const h = setup(
    200,
    voiceChannel({ e2ee_mode: "Open", allow_guests: true, max_users: 2 }),
  );
  const channel = h.add({
    e2ee_mode: "Open",
    allow_guests: true,
    max_users: 2,
  });

  await channel.edit({ name: "renamed" });

  assert.equal(h.calls[0].body, '{"name":"renamed"}');
  assert.equal(channel.voiceE2eeMode, "Open");
  assert.equal(channel.voiceAllowGuests, true);
});

// The API client rejects with the response body as TEXT, not as an object.
// A caller that looks for the error type has to parse it.
test("a refused edit rejects with the server's error body and changes nothing", async () => {
  const h = setup(400, { type: "VoiceCallActive" });
  const channel = h.add({ e2ee_mode: "EncryptedOnly" });

  const error = await rejection(channel.edit({ voice: { e2ee_mode: "Open" } }));

  assert.equal(error, '{"type":"VoiceCallActive"}');
  assert.equal(channel.voiceE2eeMode, "EncryptedOnly");
});

test("createChannel sends voice as given and reads the new channel's mode", async () => {
  const h = setup(
    200,
    voiceChannel({ e2ee_mode: "Open", allow_guests: true }, NEW_CH),
  );
  const server = h.client.servers.getOrCreate(SERVER, {
    _id: SERVER,
    owner: ME,
    name: "server",
    channels: [],
    default_permissions: 0,
  } as never);

  const channel = await server.createChannel({
    type: "Voice",
    name: "voice",
    voice: { e2ee_mode: "Open", allow_guests: true },
  });

  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].method, "POST");
  assert.equal(h.calls[0].path, `/api/servers/${SERVER}/channels`);
  assert.equal(
    h.calls[0].body,
    '{"type":"Voice","name":"voice","voice":{"e2ee_mode":"Open","allow_guests":true}}',
  );
  assert.equal(channel.id, NEW_CH);
  assert.equal(channel.voiceE2eeMode, "Open");
  assert.equal(channel.voiceAllowGuests, true);
});
