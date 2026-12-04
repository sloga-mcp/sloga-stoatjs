/**
 * Guest access, slice G4, stoat.js events lane.
 *
 * Guest status and the server's guest settings follow the server across a
 * reconnect and through update events:
 * - a second Ready whose self user has no `guest` key ends guest status
 *   (this is how an upgrade to a full account arrives);
 * - a second Ready with another expiry replaces the old one;
 * - UserUpdate clear ["Guest"] and data { guest: null } both end it;
 * - ServerUpdate clear ["GuestVoiceChannel"] and data { allow_guests } land;
 * - a reconnect Ready refreshes the guest settings of a known server.
 *
 * Run from anywhere:
 *
 *   node --test --conditions=browser test/guestEvents.test.ts
 *
 * Set `STOATJS_SRC` to another `src/` tree for a known-bad control.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { loadSrc } from "./loadSrc.ts";

type ClientModule = typeof import("../src/Client.ts");
type EventsModule = typeof import("../src/events/v1.ts");
type StoatClient = InstanceType<ClientModule["Client"]>;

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

const ME = "01K6G400000000000000000001";
const OTHER = "01K6G400000000000000000002";
const SERVER = "01K6G400000000000000000003";
const VOICE = "01K6G400000000000000000004";

const EXPIRES_A = "2026-12-05T10:00:00.000Z";
const EXPIRES_B = "2026-12-06T18:30:00.000Z";

type ServerEvent = { type: string } & Record<string, unknown>;

function noop(): void {}

function setup(): {
  client: StoatClient;
  fire: (event: ServerEvent) => Promise<void>;
} {
  globalThis.fetch = (() => new Promise<never>(noop)) as never;

  const client = new Client(
    { autoReconnect: false, syncUnreads: false } as never,
    CONFIG as never,
  );

  return {
    client,
    fire: (event) => handleEvent(client, event as never, noop as never),
  };
}

function selfUser(guest?: unknown): Record<string, unknown> {
  return {
    _id: ME,
    username: "me",
    discriminator: "0001",
    relationship: "User",
    online: true,
    ...(guest === undefined ? {} : { guest }),
  };
}

function otherUser(guest?: unknown): Record<string, unknown> {
  return {
    _id: OTHER,
    username: "other",
    discriminator: "0002",
    relationship: "None",
    online: true,
    ...(guest === undefined ? {} : { guest }),
  };
}

function serverObject(extra: Record<string, unknown> = {}) {
  return {
    _id: SERVER,
    owner: OTHER,
    name: "Guests welcome",
    channels: [],
    roles: {},
    default_permissions: 0,
    ...extra,
  };
}

function ready(
  users: Record<string, unknown>[],
  servers: Record<string, unknown>[] = [],
): ServerEvent {
  return { type: "Ready", users, servers, channels: [], members: [] };
}

function stored(client: StoatClient, id: string) {
  return client.users.getUnderlyingObject(id).guestInfo;
}

test("Ready with a guest self user marks the session user a guest", async () => {
  const { client, fire } = setup();

  await fire(ready([selfUser({ expires_at: EXPIRES_A, server: SERVER })]));

  assert.equal(client.user?.id, ME);
  assert.equal(client.user?.guest, true);
  assert.equal(client.user?.guestExpiresAt?.toISOString(), EXPIRES_A);
  assert.equal(client.user?.guestServerId, SERVER);
});

test("a second Ready without `guest` ends guest status", async () => {
  const { client, fire } = setup();

  await fire(ready([selfUser({ expires_at: EXPIRES_A, server: SERVER })]));
  assert.equal(client.user?.guest, true);

  await fire(ready([selfUser()]));

  assert.equal(client.user?.guest, false);
  assert.equal(client.user?.guestExpiresAt, undefined);
  assert.equal(client.user?.guestServerId, undefined);
  assert.equal(stored(client, ME), undefined);
});

test("a second Ready with another expiry replaces the old one", async () => {
  const { client, fire } = setup();

  await fire(ready([selfUser({ expires_at: EXPIRES_A, server: SERVER })]));
  await fire(ready([selfUser({ expires_at: EXPIRES_B, server: SERVER })]));

  assert.equal(client.user?.guest, true);
  assert.equal(client.user?.guestExpiresAt?.toISOString(), EXPIRES_B);
  assert.equal(client.user?.guestServerId, SERVER);
});

test("a second Ready replaces the details, it does not merge them", async () => {
  const { client, fire } = setup();

  await fire(ready([selfUser({ expires_at: EXPIRES_A, server: SERVER })]));
  // Still a guest, but the server sent no usable details this time
  await fire(ready([selfUser({})]));

  assert.equal(client.user?.guest, true);
  assert.equal(client.user?.guestExpiresAt, undefined);
  assert.equal(client.user?.guestServerId, undefined);
});

test("a second Ready can turn a known user into a guest", async () => {
  const { client, fire } = setup();

  await fire(ready([selfUser(), otherUser()]));
  assert.equal(client.users.get(OTHER)?.guest, false);

  await fire(
    ready([selfUser(), otherUser({ expires_at: EXPIRES_A, server: SERVER })]),
  );

  assert.equal(client.users.get(OTHER)?.guest, true);
  assert.equal(
    client.users.get(OTHER)?.guestExpiresAt?.toISOString(),
    EXPIRES_A,
  );
  assert.equal(client.user?.guest, false);
});

test("an identical reconnect Ready writes nothing", async () => {
  const { client, fire } = setup();

  const guest = { expires_at: EXPIRES_A, server: SERVER };
  await fire(ready([selfUser(guest)]));
  const before = stored(client, ME);
  assert.ok(before);

  await fire(ready([selfUser({ ...guest })]));

  // Same stored object: nothing was written, so no reader is woken
  assert.equal(stored(client, ME), before);
  assert.equal(client.user?.guestExpiresAt?.toISOString(), EXPIRES_A);
});

test('UserUpdate clearing "Guest" ends guest status', async () => {
  const { client, fire } = setup();

  await fire(ready([selfUser({ expires_at: EXPIRES_A, server: SERVER })]));
  assert.equal(client.user?.guest, true);

  await fire({ type: "UserUpdate", id: ME, data: {}, clear: ["Guest"] });

  assert.equal(client.user?.guest, false);
  assert.equal(client.user?.guestExpiresAt, undefined);
});

test("UserUpdate with guest: null ends guest status", async () => {
  const { client, fire } = setup();

  await fire(ready([selfUser({ expires_at: EXPIRES_A, server: SERVER })]));
  await fire({ type: "UserUpdate", id: ME, data: { guest: null } });

  assert.equal(client.user?.guest, false);
});

test("a UserUpdate without `guest` keeps guest status", async () => {
  const { client, fire } = setup();

  await fire(ready([selfUser({ expires_at: EXPIRES_A, server: SERVER })]));
  await fire({ type: "UserUpdate", id: ME, data: { display_name: "Me" } });

  assert.equal(client.user?.displayName, "Me");
  assert.equal(client.user?.guest, true);
  assert.equal(client.user?.guestExpiresAt?.toISOString(), EXPIRES_A);
});

test('ServerUpdate clearing "GuestVoiceChannel" removes the channel', async () => {
  const { client, fire } = setup();

  await fire(
    ready(
      [selfUser()],
      [serverObject({ allow_guests: true, guest_voice_channel: VOICE })],
    ),
  );
  assert.equal(client.servers.get(SERVER)?.guestVoiceChannelId, VOICE);

  await fire({
    type: "ServerUpdate",
    id: SERVER,
    data: {},
    clear: ["GuestVoiceChannel"],
  });

  assert.equal(client.servers.get(SERVER)?.guestVoiceChannelId, undefined);
  assert.equal(client.servers.get(SERVER)?.allowGuests, true);
});

test("ServerUpdate allow_guests false after true turns guests off", async () => {
  const { client, fire } = setup();

  await fire(ready([selfUser()], [serverObject({ allow_guests: true })]));
  assert.equal(client.servers.get(SERVER)?.allowGuests, true);

  await fire({
    type: "ServerUpdate",
    id: SERVER,
    data: { allow_guests: false },
  });

  assert.equal(client.servers.get(SERVER)?.allowGuests, false);
});

test("a reconnect Ready turns guests on for a known server", async () => {
  const { client, fire } = setup();

  await fire(ready([selfUser()], [serverObject()]));
  assert.equal(client.servers.get(SERVER)?.allowGuests, false);
  assert.equal(client.servers.get(SERVER)?.guestVoiceChannelId, undefined);

  await fire(
    ready(
      [selfUser()],
      [serverObject({ allow_guests: true, guest_voice_channel: VOICE })],
    ),
  );

  assert.equal(client.servers.get(SERVER)?.allowGuests, true);
  assert.equal(client.servers.get(SERVER)?.guestVoiceChannelId, VOICE);
});

test("a reconnect Ready turns guests off for a known server", async () => {
  const { client, fire } = setup();

  await fire(
    ready(
      [selfUser()],
      [serverObject({ allow_guests: true, guest_voice_channel: VOICE })],
    ),
  );
  await fire(ready([selfUser()], [serverObject()]));

  assert.equal(client.servers.get(SERVER)?.allowGuests, false);
  assert.equal(client.servers.get(SERVER)?.guestVoiceChannelId, undefined);
});
