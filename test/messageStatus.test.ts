/**
 * Message status in 1:1 direct messages (delivered / opened marks).
 *
 * - `ChannelStatus` is kept only for the other person of a cached direct
 *   message of this user: never this user's own pointers, never a third
 *   party's, never a group or a server channel.
 * - `Client.channelStatus` pointers only move forward (ULID order), from
 *   events and from `Channel.fetchStatus` alike; `enabled: false` clears
 *   them, and a status turned on again starts from what it carries.
 * - `Channel.noteDelivered` waits 1.5 s from the first report, merges the
 *   reports in that window into one raw `PUT /channels/:c/delivered/:m` for
 *   the newest id, never reports backwards, and goes out with `flushAck`.
 *   A live message from the other person reports itself, and so does each
 *   of the 20 newest direct messages left unread at Ready (by the server's
 *   `last_message_id` from the Ready payload, never the cached one, spread
 *   250 ms apart). A failed request is retried twice unless refused (4xx)
 *   or overtaken; every check runs again right before each request.
 * - With an E2EE adapter, nothing is reported for a direct message unless
 *   `isPlainConversation` answers exactly `true`: a seeded envelope id never
 *   reaches the plain routes.
 * - Nothing is reported while status is known off in that DM, or to a bot
 *   or a blocked peer; a block or unblock forgets the stored status, and an
 *   event or a clear drops a status read already in flight.
 * - `FeatureDisabled` turns message status off for the session; logout
 *   drops what waits.
 * - `Channel.noteOpened` sends a raw `PUT /channels/:c/opened/:m` (no body)
 *   for the newest message, muted direct messages too, and never acks: the
 *   read pointer stays where it was. It is batched, forward only (against
 *   what it reported, not the read pointer), re-checked, retried and flushed
 *   like delivered, and a "mark as unread" holds it until a newer message.
 * - Nothing is sent while the server does not advertise
 *   `features.message_status`, or while the session user has it off.
 * - The session user's `messageStatusSetting` is true unless the server
 *   sent an explicit false, and is never taken from another user's update.
 *
 * Run from the package root:
 *
 *   node --test --conditions=browser test/messageStatus.test.ts
 *
 * To run the same cases against another `src/` tree, such as a known-bad
 * control, set `STOATJS_SRC` to its absolute path. The tree needs a sibling
 * `node_modules` symlink (see loadSrc.ts).
 */
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";

import { loadSrc } from "./loadSrc.ts";

type ClientModule = typeof import("../src/Client.ts");
type EventsModule = typeof import("../src/events/v1.ts");
type StoatClient = InstanceType<ClientModule["Client"]>;
type StoatChannel = NonNullable<ReturnType<StoatClient["channels"]["get"]>>;

const { Client } = await loadSrc<ClientModule>("Client.ts");
const { handleEvent } = await loadSrc<EventsModule>("events/v1.ts");

const BASE = "https://api.test";

/** Configuration with `message_status` as given (absent when undefined) */
function config(messageStatus?: boolean) {
  return {
    revolt: "test",
    features: {
      autumn: { enabled: false, url: "" },
      january: { enabled: false, url: "" },
      ...(messageStatus === undefined ? {} : { message_status: messageStatus }),
    },
    ws: "ws://127.0.0.1:9",
    app: "",
    vapid: "",
    build: {},
  };
}

const ME = "01K8A000000000000000000001";
const OTHER = "01K8A000000000000000000002";
const THIRD = "01K8A000000000000000000003";
const DM = "01K8A000000000000000000004";
const GROUP = "01K8A000000000000000000005";
const DM_2 = "01K8A000000000000000000006";
const SERVER_CHANNEL = "01K8A000000000000000000007";
const M1 = "01K8B000000000000000000011";
const M2 = "01K8B000000000000000000012";
const M3 = "01K8B000000000000000000013";
const M4 = "01K8B000000000000000000014";
const ENCRYPTED = "01K8B000000000000000000015";

type Request = { url: string; method: string; keepalive: boolean };

type Harness = {
  client: StoatClient;
  dm: StoatChannel;
  requests: Request[];
  /** Body answered to `GET /channels/:id/status` */
  statusReply: { value: unknown };
  fire: (event: Record<string, unknown>) => Promise<void>;
};

function noop(): void {}

/** Let promise callbacks (fetch stubs, `.then`) run */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

/**
 * A fresh offline client signed in as ME, with a direct message to OTHER
 * and a group of ME, OTHER and THIRD, that records every request it makes
 */
function setup(
  options: {
    messageStatus?: boolean;
    privacy?: unknown;
    syncUnreads?: boolean;
  } = {},
): Harness {
  for (const id of [ME, OTHER, THIRD, DM, GROUP, DM_2, M1, M2, M3, M4]) {
    assert.match(id, /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/, `${id} is not a ULID`);
  }

  const requests: Request[] = [];
  const statusReply: { value: unknown } = { value: { enabled: false } };

  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    requests.push({
      url,
      method: init?.method ?? "GET",
      keepalive: init?.keepalive === true,
    });

    // The typed client ends every path with `?`
    const path = new URL(url).pathname;
    if (path.endsWith("/status")) {
      return new Response(JSON.stringify(statusReply.value), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (path.endsWith("/sync/unreads")) {
      return new Response("[]", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(null, { status: 204 });
  }) as never;

  const client = new Client(
    {
      autoReconnect: false,
      baseURL: BASE,
      syncUnreads: options.syncUnreads ?? false,
    },
    config("messageStatus" in options ? options.messageStatus : true) as never,
  );

  client.user = client.users.getOrCreate(ME, {
    _id: ME,
    username: "me",
    discriminator: "0001",
    relationship: "User",
    online: true,
    ...("privacy" in options ? { privacy: options.privacy } : {}),
  } as never);

  for (const id of [OTHER, THIRD]) {
    client.users.getOrCreate(id, {
      _id: id,
      username: id,
      discriminator: "0002",
      relationship: "Friend",
      online: true,
    } as never);
  }

  const dm = client.channels.getOrCreate(DM, {
    _id: DM,
    channel_type: "DirectMessage",
    active: true,
    recipients: [ME, OTHER],
    last_message_id: M2,
  } as never);

  client.channels.getOrCreate(GROUP, {
    _id: GROUP,
    channel_type: "Group",
    name: "group",
    owner: ME,
    recipients: [ME, OTHER, THIRD],
  } as never);

  return {
    client,
    dm,
    requests,
    statusReply,
    fire: (event) => handleEvent(client, event as never, noop as never),
  };
}

function status(
  channel: string,
  user: string,
  enabled: boolean,
  pointers: { delivered_to?: string; opened_to?: string } = {},
): Record<string, unknown> {
  return { type: "ChannelStatus", channel, user, enabled, ...pointers };
}

/** A live `Message` event in the direct message */
function message(id: string, author: string): Record<string, unknown> {
  return { type: "Message", _id: id, channel: DM, author, content: "text" };
}

/** Mute every channel, the way the app's option reports it */
function mute(client: StoatClient): void {
  const options = client.options as { channelExclusiveMuted: () => boolean };
  options.channelExclusiveMuted = () => true;
}

/** A direct message as the server lists it in Ready */
function wireDm(id: string, peer: string, last: string) {
  return {
    _id: id,
    channel_type: "DirectMessage",
    active: true,
    recipients: [ME, peer],
    last_message_id: last,
  };
}

/**
 * Answer `/sync/unreads` with `unreads` (channel id -> read pointer),
 * recording every request like `setup` does
 */
function serveUnreads(requests: Request[], unreads: Record<string, string>) {
  const ok = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    if (!new URL(String(input)).pathname.endsWith("/sync/unreads")) {
      return ok(input as never, init);
    }
    requests.push({ url: String(input), method: "GET", keepalive: false });
    const body = Object.entries(unreads).map(([channel, last]) => ({
      _id: { channel, user: ME },
      last_id: last,
    }));
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as never;
}

function delivered(requests: Request[]): Request[] {
  return requests.filter((r) => r.url.includes("/delivered/"));
}

function acks(requests: Request[]): Request[] {
  return requests.filter((r) => r.url.includes("/ack/"));
}

function opened(requests: Request[]): Request[] {
  return requests.filter((r) => r.url.includes("/opened/"));
}

function timers(t: TestContext): void {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
}

/**
 * Mock timeouts only: `noteEncryptedMessage` refuses an id dated after the
 * clock, so the seed cases keep the real date
 */
function timeouts(t: TestContext): void {
  t.mock.timers.enable({ apis: ["setTimeout"] });
}

// ChannelStatus filtering

test("ChannelStatus from the other person of the DM is stored", async () => {
  const { client, fire } = setup();

  await fire(status(DM, OTHER, true, { delivered_to: M2, opened_to: M1 }));

  assert.deepEqual(client.channelStatus.get(DM), {
    enabled: true,
    deliveredTo: M2,
    openedTo: M1,
  });
});

test("ChannelStatus naming this user is dropped", async () => {
  const { client, fire } = setup();

  await fire(status(DM, ME, true, { delivered_to: M2, opened_to: M1 }));

  assert.equal(client.channelStatus.has(DM), false);
});

test("ChannelStatus naming someone outside the DM is dropped", async () => {
  const { client, fire } = setup();

  await fire(status(DM, THIRD, true, { delivered_to: M2 }));

  assert.equal(client.channelStatus.has(DM), false);
});

test("ChannelStatus for a group, a server channel or an unknown channel is dropped", async () => {
  const { client, fire } = setup();
  client.channels.getOrCreate(SERVER_CHANNEL, {
    _id: SERVER_CHANNEL,
    channel_type: "TextChannel",
    server: "01K8A000000000000000000008",
    name: "general",
  } as never);

  await fire(status(GROUP, OTHER, true, { delivered_to: M2 }));
  await fire(status(SERVER_CHANNEL, OTHER, true, { delivered_to: M2 }));
  await fire(status(DM_2, OTHER, true, { delivered_to: M2 }));

  assert.equal(client.channelStatus.size, 0);
});

test("ChannelStatus inside a Bulk is applied", async () => {
  const { client, fire } = setup();

  await fire({
    type: "Bulk",
    v: [
      status(DM, ME, true, { delivered_to: M3 }),
      status(DM, OTHER, true, { delivered_to: M1 }),
    ],
  });

  assert.deepEqual(client.channelStatus.get(DM), {
    enabled: true,
    deliveredTo: M1,
  });
});

// Forward-only pointers

test("pointers only move forward, each on its own", async () => {
  const { client, fire } = setup();

  await fire(status(DM, OTHER, true, { delivered_to: M3, opened_to: M2 }));
  // Older on both: nothing moves
  await fire(status(DM, OTHER, true, { delivered_to: M2, opened_to: M1 }));
  assert.deepEqual(client.channelStatus.get(DM), {
    enabled: true,
    deliveredTo: M3,
    openedTo: M2,
  });

  // Newer opened, older delivered: only opened moves
  await fire(status(DM, OTHER, true, { delivered_to: M1, opened_to: M3 }));
  assert.deepEqual(client.channelStatus.get(DM), {
    enabled: true,
    deliveredTo: M3,
    openedTo: M3,
  });

  // A pointer that is not a message id is ignored
  await fire(status(DM, OTHER, true, { delivered_to: "zzz", opened_to: M4 }));
  assert.deepEqual(client.channelStatus.get(DM), {
    enabled: true,
    deliveredTo: M3,
    openedTo: M4,
  });
});

test("an older fetchStatus reply does not move pointers back", async () => {
  const { client, dm, fire, statusReply } = setup();

  await fire(status(DM, OTHER, true, { delivered_to: M3, opened_to: M2 }));
  statusReply.value = { enabled: true, delivered_to: M1, opened_to: M1 };
  await dm.fetchStatus();

  assert.deepEqual(client.channelStatus.get(DM), {
    enabled: true,
    deliveredTo: M3,
    openedTo: M2,
  });
});

test("fetchStatus stores the reply and rejects a reply that is not a status", async () => {
  const { client, dm, requests, statusReply } = setup();

  statusReply.value = { enabled: true, delivered_to: M2 };
  await dm.fetchStatus();
  assert.deepEqual(client.channelStatus.get(DM), {
    enabled: true,
    deliveredTo: M2,
  });
  assert.deepEqual(
    requests.map((r) => [r.method, r.url]),
    [["GET", `${BASE}/channels/${DM}/status`]],
  );

  statusReply.value = { delivered_to: M3 };
  await assert.rejects(dm.fetchStatus());
  assert.deepEqual(client.channelStatus.get(DM), {
    enabled: true,
    deliveredTo: M2,
  });
});

// enabled:false clears

test("enabled false clears the pointers, and on again starts afresh", async () => {
  const { client, fire } = setup();

  await fire(status(DM, OTHER, true, { delivered_to: M3, opened_to: M3 }));
  await fire(status(DM, OTHER, false));
  assert.deepEqual(client.channelStatus.get(DM), { enabled: false });

  // Pointers on an enabled:false event are not kept either
  await fire(status(DM, OTHER, false, { delivered_to: M4 }));
  assert.deepEqual(client.channelStatus.get(DM), { enabled: false });

  // On again: older pointers than before the switch-off are taken as sent
  await fire(status(DM, OTHER, true));
  assert.deepEqual(client.channelStatus.get(DM), { enabled: true });
  await fire(status(DM, OTHER, true, { delivered_to: M1 }));
  assert.deepEqual(client.channelStatus.get(DM), {
    enabled: true,
    deliveredTo: M1,
  });
});

test("a fetchStatus reply of enabled false clears the pointers", async () => {
  const { client, dm, fire, statusReply } = setup();

  await fire(status(DM, OTHER, true, { delivered_to: M3, opened_to: M2 }));
  statusReply.value = { enabled: false };
  await dm.fetchStatus();

  assert.deepEqual(client.channelStatus.get(DM), { enabled: false });
});

// Trailing delivered PUT

test("delivered reports in one window merge into one PUT for the newest id", (t) => {
  timers(t);
  const { dm, requests } = setup();

  dm.noteDelivered(M1);
  dm.noteDelivered(M3);
  dm.noteDelivered(M2);
  t.mock.timers.tick(1499);
  assert.deepEqual(delivered(requests), [], "nothing before 1.5 s");

  t.mock.timers.tick(1);
  assert.deepEqual(delivered(requests), [
    {
      url: `${BASE}/channels/${DM}/delivered/${M3}`,
      method: "PUT",
      keepalive: false,
    },
  ]);

  // At or before what was sent: never reported again
  dm.noteDelivered(M3);
  dm.noteDelivered(M2);
  t.mock.timers.tick(5000);
  assert.equal(delivered(requests).length, 1);

  // A newer one starts a new window
  dm.noteDelivered(M4);
  t.mock.timers.tick(1500);
  assert.deepEqual(
    delivered(requests).map((r) => r.url),
    [
      `${BASE}/channels/${DM}/delivered/${M3}`,
      `${BASE}/channels/${DM}/delivered/${M4}`,
    ],
  );
});

test("the window is not pushed back by later reports", (t) => {
  timers(t);
  const { dm, requests } = setup();

  dm.noteDelivered(M1);
  t.mock.timers.tick(1000);
  dm.noteDelivered(M2);
  t.mock.timers.tick(500);

  assert.deepEqual(
    delivered(requests).map((r) => r.url),
    [`${BASE}/channels/${DM}/delivered/${M2}`],
  );
});

test("a waiting delivered report is sent by flushAck, with keepalive", (t) => {
  timers(t);
  const { client, dm, requests } = setup();

  dm.noteDelivered(M2);
  client.flushAcks();
  assert.deepEqual(delivered(requests), [
    {
      url: `${BASE}/channels/${DM}/delivered/${M2}`,
      method: "PUT",
      keepalive: true,
    },
  ]);

  // Nothing left for the timer to send
  t.mock.timers.tick(5000);
  assert.equal(delivered(requests).length, 1);
});

/**
 * Answer every delivered PUT with `status` (and `body`), still recording it.
 * A `status` of 0 rejects, like a network failure.
 */
function failDelivered(status: number, body?: unknown): () => void {
  return failRoute("/delivered/", status, body);
}

/** {@link failDelivered} for the PUTs whose URL holds `segment` */
function failRoute(
  segment: string,
  status: number,
  body?: unknown,
): () => void {
  const ok = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const response = await ok(input as never, init);
    if (!String(input).includes(segment)) return response;
    if (status === 0) throw new TypeError("network down");
    return new Response(body === undefined ? null : JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }) as never;
  return () => (globalThis.fetch = ok);
}

test("a failed delivered PUT is retried twice, then the id may be reported again", async (t) => {
  timers(t);
  const { dm, requests } = setup();
  const restore = failDelivered(500);
  const warn = t.mock.method(console, "warn", noop);

  dm.noteDelivered(M2);
  t.mock.timers.tick(1500);
  await settle();
  assert.equal(delivered(requests).length, 1);

  t.mock.timers.tick(2000);
  await settle();
  assert.equal(delivered(requests).length, 2, "first retry after 2 s");

  t.mock.timers.tick(4000);
  await settle();
  assert.equal(delivered(requests).length, 3, "second retry after 4 s");

  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(delivered(requests).length, 3, "no third retry");
  assert.equal(warn.mock.callCount(), 1);

  restore();
  dm.noteDelivered(M2);
  t.mock.timers.tick(1500);
  assert.equal(delivered(requests).length, 4);
  assert.ok(delivered(requests).every((r) => r.url.endsWith(`/${M2}`)));
});

test("a network failure is retried", async (t) => {
  timers(t);
  const { dm, requests } = setup();
  const restore = failDelivered(0);
  t.mock.method(console, "warn", noop);

  dm.noteDelivered(M2);
  t.mock.timers.tick(1500);
  await settle();
  restore();
  t.mock.timers.tick(2000);
  await settle();

  assert.equal(delivered(requests).length, 2);
});

test("a refused delivered PUT (4xx) is not retried", async (t) => {
  timers(t);
  const { dm, requests } = setup();
  failDelivered(429);
  t.mock.method(console, "warn", noop);

  dm.noteDelivered(M2);
  t.mock.timers.tick(1500);
  await settle();
  t.mock.timers.tick(60_000);
  await settle();

  assert.equal(delivered(requests).length, 1);
});

test("a retry is dropped once a newer report went out", async (t) => {
  timers(t);
  const { dm, requests } = setup();
  const restore = failDelivered(500);
  t.mock.method(console, "warn", noop);

  dm.noteDelivered(M2);
  t.mock.timers.tick(1500);
  await settle();
  restore();

  // M3 goes out at 3000, before M2's retry at 3500
  dm.noteDelivered(M3);
  t.mock.timers.tick(1500);
  await settle();
  t.mock.timers.tick(60_000);
  await settle();

  assert.deepEqual(
    delivered(requests).map((r) => r.url.split("/").pop()),
    [M2, M3],
  );
});

test("FeatureDisabled on a delivered PUT turns message status off for the session", async (t) => {
  timers(t);
  const { client, dm, requests } = setup();
  failDelivered(400, { type: "FeatureDisabled", feature: "message_status" });
  t.mock.method(console, "warn", noop);
  mute(client);

  dm.noteDelivered(M1);
  t.mock.timers.tick(1500);
  await settle();
  assert.equal(client.messageStatusSupported(), false);

  dm.noteDelivered(M2);
  dm.noteOpened();
  client.flushAcks();
  await dm.fetchStatus();
  t.mock.timers.tick(60_000);
  await settle();

  assert.deepEqual(
    requests.map((r) => r.url.split("/").pop()),
    [M1],
    "only the refused report",
  );
});

test("FeatureDisabled on fetchStatus turns message status off for the session", async () => {
  const { client, dm, statusReply } = setup();
  const ok = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    await ok(input as never, init);
    return new Response(
      JSON.stringify({ type: "FeatureDisabled", feature: "message_status" }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }) as never;
  statusReply.value = { enabled: true };

  await assert.rejects(dm.fetchStatus());
  assert.equal(client.messageStatusSupported(), false);
});

test("delivered skips encrypted rows, own messages, groups and a bot session", (t) => {
  timers(t);
  const { client, dm, requests, fire } = setup();
  // Plain by the adapter's word, so only the row check stops ENCRYPTED
  client.e2ee = {
    isEncryptedMessage: (id: string) => id === ENCRYPTED,
    isPlainConversation: () => true,
  } as never;

  dm.noteDelivered(ENCRYPTED);
  dm.noteDelivered("not-a-ulid");
  // A cached message of this user's own
  void fire(message(M3, ME));
  dm.noteDelivered(M3);
  client.channels.get(GROUP)!.noteDelivered(M1);
  t.mock.timers.tick(5000);
  assert.deepEqual(delivered(requests), []);

  client.users.updateUnderlyingObject(ME, "bot", { owner: OTHER } as never);
  dm.noteDelivered(M4);
  t.mock.timers.tick(5000);
  assert.deepEqual(delivered(requests), []);
});

test("a live message from the other person reports delivered; one from this user does not", async (t) => {
  timers(t);
  const { requests, fire } = setup();

  await fire(message(M3, ME));
  t.mock.timers.tick(1500);
  assert.deepEqual(delivered(requests), []);

  await fire(message(M4, OTHER));
  t.mock.timers.tick(1500);
  assert.deepEqual(
    delivered(requests).map((r) => r.url),
    [`${BASE}/channels/${DM}/delivered/${M4}`],
  );
});

test("Ready reports delivered once for each direct message left unread", async (t) => {
  timers(t);
  const { client, requests, fire } = setup({ syncUnreads: true });
  // A second DM whose last message is already read
  client.channels.getOrCreate(DM_2, {
    _id: DM_2,
    channel_type: "DirectMessage",
    active: true,
    recipients: [ME, THIRD],
    last_message_id: M1,
  } as never);
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, method: init?.method ?? "GET", keepalive: false });
    if (new URL(url).pathname.endsWith("/sync/unreads")) {
      return new Response(
        JSON.stringify([
          { _id: { channel: DM, user: ME }, last_id: M1 },
          { _id: { channel: DM_2, user: ME }, last_id: M1 },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(null, { status: 204 });
  }) as never;

  await fire({
    type: "Ready",
    channels: [wireDm(DM, OTHER, M2), wireDm(DM_2, THIRD, M1)],
  });
  t.mock.timers.tick(1500);

  assert.deepEqual(
    delivered(requests).map((r) => r.url),
    [`${BASE}/channels/${DM}/delivered/${M2}`],
  );
});

// Opened

test("noteOpened PUTs /opened for the newest message of a muted DM and never acks", async (t) => {
  timers(t);
  const { client, dm, requests } = setup();
  mute(client);
  assert.equal(dm.unread, false, "a muted DM never reads as unread");

  dm.noteOpened();
  t.mock.timers.tick(1499);
  assert.deepEqual(requests, [], "nothing before 1.5 s");
  t.mock.timers.tick(1);
  await settle();

  // The exact request: the backend route is built to match it
  assert.deepEqual(requests, [
    {
      url: `${BASE}/channels/${DM}/opened/${M2}`,
      method: "PUT",
      keepalive: false,
    },
  ]);
  assert.equal(
    client.channelUnreads.get(DM)?.lastMessageId,
    undefined,
    "the read pointer is the ack's alone",
  );

  // Already reported: nothing more, and never an ack
  dm.noteOpened();
  client.flushAcks();
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(requests.length, 1);
  assert.deepEqual(acks(requests), []);
});

test("noteOpened sends no body and the session's auth headers", async (t) => {
  timers(t);
  const { client, dm } = setup();
  const seen: RequestInit[] = [];
  const ok = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    if (String(input).includes("/opened/")) seen.push(init ?? {});
    return ok(input as never, init);
  }) as never;

  dm.noteOpened();
  t.mock.timers.tick(1500);
  await settle();

  assert.equal(seen.length, 1);
  assert.equal(seen[0].body, undefined);
  assert.deepEqual(seen[0].headers, client.api.auth);
});

test("noteOpened reports even when the read pointer is already at the newest message", async (t) => {
  timers(t);
  const { client, dm, requests } = setup();

  // The ordinary read path acked first, as an unmuted open DM does
  await dm.ack(M2, true);
  await settle();
  assert.equal(client.channelUnreads.get(DM)?.lastMessageId, M2);
  requests.length = 0;

  dm.noteOpened();
  t.mock.timers.tick(1500);

  assert.deepEqual(
    requests.map((r) => r.url),
    [`${BASE}/channels/${DM}/opened/${M2}`],
  );
});

test("noteOpened never undoes a mark as unread, and is held by it until a newer message arrives", async (t) => {
  timers(t);
  const { client, dm, requests, fire } = setup();

  // Mark unread at M1 (as the message menu does), then flush that ack
  await dm.ack(M1, true, false, true);
  await settle();
  requests.length = 0;

  dm.noteOpened();
  client.flushAcks();
  t.mock.timers.tick(5000);
  assert.deepEqual(requests, []);
  assert.equal(client.channelUnreads.get(DM)?.lastMessageId, M1);

  await fire(message(M3, OTHER));
  dm.noteOpened();
  t.mock.timers.tick(1500);
  assert.deepEqual(
    opened(requests).map((r) => r.url),
    [`${BASE}/channels/${DM}/opened/${M3}`],
  );
  assert.deepEqual(acks(requests), []);
  assert.equal(
    client.channelUnreads.get(DM)?.lastMessageId,
    M1,
    "still unread: opened never acks",
  );
});

test("opened reports in one window merge into one PUT for the newest id", async (t) => {
  timers(t);
  const { client, dm, requests, fire } = setup();
  mute(client);

  dm.noteOpened();
  t.mock.timers.tick(1000);
  // This user's own message is the newest: reported as it would be acked
  await fire(message(M3, ME));
  dm.noteOpened();
  t.mock.timers.tick(500);

  assert.deepEqual(
    opened(requests).map((r) => r.url),
    [`${BASE}/channels/${DM}/opened/${M3}`],
  );

  // A newer one starts a new window
  await fire(message(M4, OTHER));
  dm.noteOpened();
  t.mock.timers.tick(1500);
  assert.deepEqual(
    opened(requests).map((r) => r.url.split("/").pop()),
    [M3, M4],
  );
  assert.deepEqual(acks(requests), []);
});

test("a waiting opened report is sent by flushAck, with keepalive", (t) => {
  timers(t);
  const { client, dm, requests } = setup();

  dm.noteOpened();
  client.flushAcks();
  assert.deepEqual(requests, [
    {
      url: `${BASE}/channels/${DM}/opened/${M2}`,
      method: "PUT",
      keepalive: true,
    },
  ]);

  t.mock.timers.tick(5000);
  assert.equal(requests.length, 1);
});

test("a failed opened PUT is retried twice, then the id may be reported again", async (t) => {
  timers(t);
  const { dm, requests } = setup();
  const restore = failRoute("/opened/", 500);
  const warn = t.mock.method(console, "warn", noop);

  dm.noteOpened();
  t.mock.timers.tick(1500);
  await settle();
  t.mock.timers.tick(2000);
  await settle();
  t.mock.timers.tick(4000);
  await settle();
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(opened(requests).length, 3, "the first try and two retries");
  assert.equal(warn.mock.callCount(), 1);

  restore();
  dm.noteOpened();
  t.mock.timers.tick(1500);
  assert.equal(opened(requests).length, 4);
  assert.ok(opened(requests).every((r) => r.url.endsWith(`/${M2}`)));
});

test("a refused opened PUT (4xx) is not retried", async (t) => {
  timers(t);
  const { dm, requests } = setup();
  failRoute("/opened/", 429);
  t.mock.method(console, "warn", noop);

  dm.noteOpened();
  t.mock.timers.tick(1500);
  await settle();
  t.mock.timers.tick(60_000);
  await settle();

  assert.equal(opened(requests).length, 1);
});

test("FeatureDisabled on an opened PUT turns message status off for the session", async (t) => {
  timers(t);
  const { client, dm, requests, fire } = setup();
  failRoute("/opened/", 400, {
    type: "FeatureDisabled",
    feature: "message_status",
  });
  t.mock.method(console, "warn", noop);
  mute(client);

  dm.noteOpened();
  t.mock.timers.tick(1500);
  await settle();
  assert.equal(client.messageStatusSupported(), false);

  await fire(message(M3, OTHER));
  dm.noteDelivered(M3);
  dm.noteOpened();
  client.flushAcks();
  await dm.fetchStatus();
  t.mock.timers.tick(60_000);
  await settle();

  assert.deepEqual(
    requests.map((r) => r.url),
    [`${BASE}/channels/${DM}/opened/${M2}`],
    "only the refused report",
  );
});

test("noteOpened sends nothing while any gate is off", async (t) => {
  timeouts(t);
  const NOT_MINE = "01K8A000000000000000000008";

  const gates: [string, (h: Harness) => Promise<void> | void][] = [
    ["all gates on (control)", noop],
    ["feature not advertised", (h) => void h.client.disableMessageStatus()],
    [
      "own setting off",
      (h) =>
        h.fire({
          type: "UserUpdate",
          id: ME,
          data: { privacy: { message_status: false } },
          clear: [],
        }),
    ],
    [
      "adapter without isPlainConversation",
      (h) => {
        h.client.e2ee = { isEncryptedMessage: () => false } as never;
      },
    ],
    [
      "adapter answering false",
      (h) => {
        h.client.e2ee = {
          isEncryptedMessage: () => false,
          isPlainConversation: () => false,
        } as never;
      },
    ],
    [
      "adapter answering a truthy non-true",
      (h) => {
        h.client.e2ee = {
          isEncryptedMessage: () => false,
          isPlainConversation: () => 1,
        } as never;
      },
    ],
    [
      "protected",
      (h) =>
        h.client.channels.updateUnderlyingObject(
          DM,
          "protected" as never,
          true as never,
        ),
    ],
    ["status known off", (h) => h.fire(status(DM, OTHER, false))],
    [
      "bot session",
      (h) =>
        h.client.users.updateUnderlyingObject(ME, "bot", {
          owner: OTHER,
        } as never),
    ],
  ];

  for (const [name, gate] of gates) {
    const h = setup();
    mute(h.client);
    await gate(h);

    h.dm.noteOpened();
    t.mock.timers.tick(60_000);
    h.client.flushAcks();
    await settle();

    assert.deepEqual(
      h.requests.map((r) => r.url),
      name.endsWith("(control)") ? [`${BASE}/channels/${DM}/opened/${M2}`] : [],
      name,
    );
  }

  // Not a recipient of the DM, a group and a server channel
  const h = setup();
  const elsewhere = [
    h.client.channels.getOrCreate(NOT_MINE, {
      _id: NOT_MINE,
      channel_type: "DirectMessage",
      active: true,
      recipients: [OTHER, THIRD],
      last_message_id: M2,
    } as never),
    h.client.channels.get(GROUP)!,
    h.client.channels.getOrCreate(SERVER_CHANNEL, {
      _id: SERVER_CHANNEL,
      channel_type: "TextChannel",
      server: "01K8A000000000000000000009",
      name: "general",
      last_message_id: M2,
    } as never),
  ];
  for (const channel of elsewhere) channel.noteOpened();
  t.mock.timers.tick(60_000);
  h.client.flushAcks();
  await settle();
  assert.deepEqual(h.requests, [], "not this user's 1:1 DM");
});

test("a waiting opened report is checked again before it is sent", async (t) => {
  const changes: [string, Change][] = [
    [
      "setting turned off",
      (h) =>
        h.fire({
          type: "UserUpdate",
          id: ME,
          data: { privacy: { message_status: false } },
          clear: [],
        }),
    ],
    [
      "conversation no longer plain",
      (_h, flags) => {
        flags.plain = false;
      },
    ],
    [
      "row now encrypted",
      (_h, flags) => {
        flags.encrypted = true;
      },
    ],
    ["status turned off", (h) => h.fire(status(DM, OTHER, false))],
    ["feature turned off", (h) => h.client.disableMessageStatus()],
    ["marked unread", (h) => h.dm.ack(M1, true, true, true)],
  ];

  timers(t);
  for (const [name, change] of changes) {
    const h = setup();
    const flags = { plain: true, encrypted: false };
    h.client.e2ee = {
      isEncryptedMessage: (id: string) => flags.encrypted && id === M2,
      isPlainConversation: () => flags.plain,
    } as never;

    h.dm.noteOpened();
    await change(h, flags);
    t.mock.timers.tick(1500);
    await settle();

    assert.deepEqual(opened(h.requests), [], name);
  }
});

test("stopMessageStatus drops a waiting opened report and its retry", async (t) => {
  timers(t);
  const first = setup();
  first.dm.noteOpened();
  first.client.stopMessageStatus();
  t.mock.timers.tick(60_000);
  await settle();
  assert.deepEqual(first.requests, [], "window");

  const second = setup();
  const restore = failRoute("/opened/", 500);
  t.mock.method(console, "warn", noop);
  second.dm.noteOpened();
  t.mock.timers.tick(1500);
  await settle();
  restore();
  second.client.stopMessageStatus();
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(opened(second.requests).length, 1, "retry");
});

test("cancelStatusReports drops a waiting opened report and its retry while status stays on", async (t) => {
  timers(t);
  // With the feature still on, the cancel is all that stops these
  const first = setup();
  first.dm.noteOpened();
  first.dm.cancelStatusReports();
  t.mock.timers.tick(60_000);
  await settle();
  assert.deepEqual(first.requests, [], "window");

  const second = setup();
  const restore = failRoute("/opened/", 500);
  t.mock.method(console, "warn", noop);
  second.dm.noteOpened();
  t.mock.timers.tick(1500);
  await settle();
  restore();
  second.dm.cancelStatusReports();
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(opened(second.requests).length, 1, "retry");
  assert.equal(second.client.messageStatusSupported(), true);
});

test("delivered and opened are reported separately for the same message", async (t) => {
  timers(t);
  const { dm, requests, fire } = setup();

  await fire(message(M3, OTHER));
  dm.noteOpened();
  t.mock.timers.tick(1500);

  assert.deepEqual(requests.map((r) => r.url).sort(), [
    `${BASE}/channels/${DM}/delivered/${M3}`,
    `${BASE}/channels/${DM}/opened/${M3}`,
  ]);
});

// Feature gate

test("messageStatusSupported is true only for features.message_status true", () => {
  for (const [messageStatus, supported] of [
    [true, true],
    [false, false],
    [undefined, false],
  ] as const) {
    const { client } = setup({ messageStatus });
    assert.equal(client.messageStatusSupported(), supported);
  }
});

for (const messageStatus of [false, undefined]) {
  test(`nothing is sent while message_status is ${messageStatus}`, async (t) => {
    timers(t);
    const { client, dm, requests, fire } = setup({ messageStatus });
    mute(client);

    dm.noteDelivered(M2);
    await fire(message(M3, OTHER));
    dm.noteOpened();
    await dm.fetchStatus();
    client.flushAcks();
    t.mock.timers.tick(5000);
    await settle();

    assert.deepEqual(requests, []);
  });
}

test("nothing is reported while the session user has message status off", async (t) => {
  timers(t);
  const { client, dm, requests, fire } = setup({
    privacy: { message_status: false },
  });
  mute(client);

  dm.noteDelivered(M2);
  await fire(message(M3, OTHER));
  dm.noteOpened();
  client.flushAcks();
  t.mock.timers.tick(5000);

  assert.deepEqual(delivered(requests), []);
  assert.deepEqual(opened(requests), []);
  assert.deepEqual(acks(requests), []);
});

// Hydration

test("messageStatusSetting is true when the server sends no privacy", () => {
  const { client } = setup();

  assert.equal(client.user!.messageStatusSetting, true);
  assert.equal(client.users.getUnderlyingObject(ME).messageStatusSetting, true);
});

test("messageStatusSetting follows an explicit privacy value", () => {
  assert.equal(
    setup({ privacy: { message_status: false } }).client.user!
      .messageStatusSetting,
    false,
  );
  assert.equal(
    setup({ privacy: { message_status: true } }).client.user!
      .messageStatusSetting,
    true,
  );
  // Privacy without the field: still on
  assert.equal(setup({ privacy: {} }).client.user!.messageStatusSetting, true);
});

test("the private UserUpdate turns the setting off and on", async () => {
  const { client, fire } = setup();

  await fire({
    type: "UserUpdate",
    id: ME,
    data: { privacy: { message_status: false } },
    clear: [],
  });
  assert.equal(client.user!.messageStatusSetting, false);

  // An update without privacy keeps the known value
  await fire({ type: "UserUpdate", id: ME, data: { online: true }, clear: [] });
  assert.equal(client.user!.messageStatusSetting, false);

  await fire({
    type: "UserUpdate",
    id: ME,
    data: { privacy: { message_status: true } },
    clear: [],
  });
  assert.equal(client.user!.messageStatusSetting, true);
});

test("privacy on another user's update is ignored", async () => {
  const { client, fire } = setup();

  await fire({
    type: "UserUpdate",
    id: OTHER,
    data: { privacy: { message_status: false }, display_name: "Other" },
    clear: [],
  });

  assert.equal(
    client.users.getUnderlyingObject(OTHER).messageStatusSetting,
    true,
  );
  // The rest of the update still lands
  assert.equal(client.users.get(OTHER)!.displayName, "Other");
});

test("Ready refreshes the session user's setting when it is already cached", async () => {
  const { client, fire } = setup();
  assert.equal(client.user!.messageStatusSetting, true);

  await fire({
    type: "Ready",
    users: [
      {
        _id: ME,
        username: "me",
        discriminator: "0001",
        relationship: "User",
        online: true,
        privacy: { message_status: false },
      },
    ],
  });

  assert.equal(client.user!.messageStatusSetting, false);
});

// Encrypted direct messages: envelope ids never reach the plain routes

/**
 * What the E2EE bridge does on every ready: the conversation-order seed
 * moves `lastMessageId` to an envelope id it does not vouch for yet
 * (`isEncryptedMessage` false), and Ready keeps the cached channel
 */
function seed(dm: StoatChannel): void {
  dm.noteEncryptedMessage(ENCRYPTED, "restored");
  assert.equal(dm.lastMessageId, ENCRYPTED, "seeded");
}

test("reconnect Ready reports the server's last_message_id, never a seeded envelope id", async (t) => {
  timeouts(t);
  const { client, dm, requests, fire } = setup({ syncUnreads: true });
  client.e2ee = {
    isEncryptedMessage: () => false,
    isPlainConversation: () => true,
  } as never;
  seed(dm);
  serveUnreads(requests, { [DM]: M1 });

  await fire({ type: "Ready", channels: [wireDm(DM, OTHER, M2)] });
  t.mock.timers.tick(60_000);

  assert.equal(dm.lastMessageId, ENCRYPTED, "the cached id is still the seed");
  assert.deepEqual(
    delivered(requests).map((r) => r.url),
    [`${BASE}/channels/${DM}/delivered/${M2}`],
  );
});

const NOT_PLAIN: [string, Record<string, unknown>][] = [
  ["no isPlainConversation", {}],
  ["undefined", { isPlainConversation: () => undefined }],
  ["false", { isPlainConversation: () => false }],
  [
    "a throw",
    {
      isPlainConversation: () => {
        throw new Error("bridge down");
      },
    },
  ],
];

for (const [answer, extra] of NOT_PLAIN) {
  test(`with an E2EE adapter answering ${answer}, nothing is reported`, async (t) => {
    timeouts(t);
    const { client, dm, requests, fire } = setup({ syncUnreads: true });
    client.e2ee = { isEncryptedMessage: () => false, ...extra } as never;
    mute(client);
    seed(dm);
    serveUnreads(requests, { [DM]: M1 });

    await fire({ type: "Ready", channels: [wireDm(DM, OTHER, M2)] });
    await fire(message(M3, OTHER));
    dm.noteDelivered(M4);
    dm.noteOpened();
    client.flushAcks();
    t.mock.timers.tick(60_000);
    await settle();

    assert.deepEqual(delivered(requests), []);
    assert.deepEqual(opened(requests), []);
    assert.deepEqual(acks(requests), []);
  });
}

test("with an E2EE adapter answering true, the DM reports as plain", async (t) => {
  timeouts(t);
  const { client, requests, fire } = setup();
  client.e2ee = {
    isEncryptedMessage: () => false,
    isPlainConversation: (id: string) => id === DM,
  } as never;

  await fire(message(M3, OTHER));
  t.mock.timers.tick(1500);

  assert.deepEqual(
    delivered(requests).map((r) => r.url),
    [`${BASE}/channels/${DM}/delivered/${M3}`],
  );
});

test("noteOpened never reports or acks a seeded envelope id when the adapter has no isPlainConversation", async (t) => {
  timeouts(t);
  const { client, dm, requests } = setup();
  client.e2ee = { isEncryptedMessage: () => false } as never;
  mute(client);
  seed(dm);

  dm.noteOpened();
  client.flushAcks();
  t.mock.timers.tick(60_000);
  await settle();

  assert.deepEqual(opened(requests), []);
  assert.deepEqual(acks(requests), []);
  assert.notEqual(client.channelUnreads.get(DM)?.lastMessageId, ENCRYPTED);
});

// A status read in flight

test("a status read in flight is dropped when an event changes the status", async () => {
  const { client, dm, fire, statusReply } = setup();
  await fire(status(DM, OTHER, true, { delivered_to: M2 }));

  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const ok = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    await gate;
    return ok(input as never, init);
  }) as never;
  statusReply.value = { enabled: true, delivered_to: M3, opened_to: M3 };

  const pending = dm.fetchStatus();
  await settle();
  await fire(status(DM, OTHER, false));
  release();
  await pending;

  assert.deepEqual(client.channelStatus.get(DM), { enabled: false });
});

// The Ready pass

test("the Ready pass reports only the 20 newest unread DMs, spread out", async (t) => {
  timers(t);
  const { client, requests, fire } = setup({ syncUnreads: true });
  const id = (prefix: string, i: number) =>
    prefix + String(i).padStart(21, "0");

  const channels = [];
  const unreads: Record<string, string> = {};
  for (let i = 0; i < 30; i++) {
    channels.push(wireDm(id("01K8C", i), id("01K8D", i), id("01K8E", i)));
    unreads[id("01K8C", i)] = M1;
  }

  // Newer than all of them, so a pass that let them through would spend
  // two of the 20 places on them
  const BOT = id("01K8F", 1);
  const BLOCKED = id("01K8F", 2);
  client.users.getOrCreate(BOT, {
    _id: BOT,
    username: "bot",
    discriminator: "0003",
    relationship: "None",
    online: true,
    bot: { owner: OTHER },
  } as never);
  client.users.getOrCreate(BLOCKED, {
    _id: BLOCKED,
    username: "blocked",
    discriminator: "0004",
    relationship: "Blocked",
    online: false,
  } as never);
  for (const [i, peer] of [BOT, BLOCKED].entries()) {
    channels.push(wireDm(id("01K8G", i), peer, id("01K8H", i)));
    unreads[id("01K8G", i)] = M1;
  }

  serveUnreads(requests, unreads);
  await fire({ type: "Ready", channels });

  t.mock.timers.tick(1500);
  assert.equal(delivered(requests).length, 1, "one at 1.5 s");
  t.mock.timers.tick(250);
  assert.equal(delivered(requests).length, 2, "the next 250 ms later");
  t.mock.timers.tick(60_000);

  const sent = delivered(requests).map((r) => r.url.split("/").pop());
  const newest = [];
  for (let i = 29; i >= 10; i--) newest.push(id("01K8E", i));
  assert.deepEqual(sent, newest);
});

// Status known off, bot and blocked peers

test("no delivered PUT while status is known off here; an unknown status does not block", async (t) => {
  timers(t);
  const { requests, fire } = setup();

  await fire(message(M2, OTHER));
  t.mock.timers.tick(1500);
  assert.equal(delivered(requests).length, 1, "unknown: sent");

  await fire(status(DM, OTHER, false));
  await fire(message(M3, OTHER));
  t.mock.timers.tick(1500);
  assert.equal(delivered(requests).length, 1, "known off: not sent");
});

for (const [peer, change] of [
  ["a bot", { bot: { owner: THIRD } }],
  ["blocked", { relationship: "Blocked" }],
  ["blocking this user", { relationship: "BlockedOther" }],
] as const) {
  test(`no delivered or opened PUT and no ack when the other person is ${peer}`, async (t) => {
    timers(t);
    const { client, dm, requests, fire } = setup();
    client.users.updateUnderlyingObject(OTHER, change as never);
    mute(client);

    await fire(message(M3, OTHER));
    dm.noteOpened();
    client.flushAcks();
    t.mock.timers.tick(60_000);

    assert.deepEqual(delivered(requests), []);
    assert.deepEqual(opened(requests), []);
    assert.deepEqual(acks(requests), []);
  });
}

// Gates

type Flags = { plain: boolean; encrypted: boolean };
type Change = (h: Harness, flags: Flags) => Promise<void> | void;

test("a waiting report is checked again before it is sent", async (t) => {
  const changes: [string, Change][] = [
    [
      "setting turned off",
      (h) =>
        h.fire({
          type: "UserUpdate",
          id: ME,
          data: { privacy: { message_status: false } },
          clear: [],
        }),
    ],
    [
      "conversation no longer plain",
      (_h, flags) => {
        flags.plain = false;
      },
    ],
    [
      "row now encrypted",
      (_h, flags) => {
        flags.encrypted = true;
      },
    ],
    ["status turned off", (h) => h.fire(status(DM, OTHER, false))],
    ["feature turned off", (h) => h.client.disableMessageStatus()],
  ];

  timers(t);
  for (const [name, change] of changes) {
    const h = setup();
    const flags = { plain: true, encrypted: false };
    h.client.e2ee = {
      isEncryptedMessage: (id: string) => flags.encrypted && id === M2,
      isPlainConversation: () => flags.plain,
    } as never;

    h.dm.noteDelivered(M2);
    await change(h, flags);
    t.mock.timers.tick(1500);

    assert.deepEqual(delivered(h.requests), [], name);
  }
});

test("ChannelStatus without a boolean enabled is dropped", async () => {
  const { client, fire } = setup();

  for (const enabled of ["true", 1, null, undefined]) {
    await fire({
      type: "ChannelStatus",
      channel: DM,
      user: OTHER,
      enabled,
      delivered_to: M2,
    });
  }

  assert.equal(client.channelStatus.has(DM), false);
});

test("a protected DM reports nothing and reads nothing", async (t) => {
  timers(t);
  const { client, dm, requests, fire } = setup();
  client.channels.updateUnderlyingObject(
    DM,
    "protected" as never,
    true as never,
  );
  assert.equal(client.isProtectedChannel(DM), true);
  mute(client);

  dm.noteDelivered(M2);
  await fire(message(M3, OTHER));
  dm.noteOpened();
  await dm.fetchStatus();
  client.flushAcks();
  t.mock.timers.tick(60_000);

  assert.deepEqual(requests, []);
});

test("noteOpened never reports or acks an encrypted row", async (t) => {
  timers(t);
  const { client, dm, requests } = setup();
  client.e2ee = {
    isEncryptedMessage: (id: string) => id === M2,
    isPlainConversation: () => true,
  } as never;
  mute(client);

  dm.noteOpened();
  client.flushAcks();
  t.mock.timers.tick(60_000);

  assert.deepEqual(opened(requests), []);
  assert.deepEqual(acks(requests), []);
});

// Blocks

function relationship(user: string, status: string): Record<string, unknown> {
  return {
    type: "UserRelationship",
    user: {
      _id: user,
      username: user,
      discriminator: "0002",
      relationship: status,
      online: true,
    },
    status,
  };
}

test("a block or an unblock forgets the stored status; another change keeps it", async () => {
  const { client, fire } = setup();
  const on = status(DM, OTHER, true, { delivered_to: M2 });

  await fire(on);
  await fire(relationship(OTHER, "Blocked"));
  assert.equal(client.channelStatus.has(DM), false, "block");

  await fire(on);
  await fire(relationship(OTHER, "None"));
  assert.equal(client.channelStatus.has(DM), false, "unblock");

  await fire(on);
  await fire(relationship(OTHER, "Friend"));
  assert.equal(client.channelStatus.has(DM), true, "befriend");

  // Someone outside the DM
  await fire(relationship(THIRD, "Blocked"));
  assert.equal(client.channelStatus.has(DM), true, "third party");
});

// Logout

test("logout drops waiting delivered reports and their retries", async (t) => {
  timers(t);
  const first = setup();
  first.dm.noteDelivered(M2);
  await first.client.logout();
  t.mock.timers.tick(60_000);
  await settle();
  assert.deepEqual(delivered(first.requests), [], "window");

  const second = setup();
  const restore = failDelivered(500);
  t.mock.method(console, "warn", noop);
  second.dm.noteDelivered(M2);
  t.mock.timers.tick(1500);
  await settle();
  restore();
  await second.client.logout();
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(delivered(second.requests).length, 1, "retry");
});

// Fix round 2

test("an adapter answering true still never reports or acks a seeded envelope id", async (t) => {
  timeouts(t);
  const { client, dm, requests } = setup();
  client.e2ee = {
    isEncryptedMessage: () => false,
    isPlainConversation: () => true,
  } as never;
  mute(client);
  seed(dm);

  dm.noteDelivered(ENCRYPTED);
  dm.noteOpened();
  client.flushAcks();
  t.mock.timers.tick(60_000);
  await settle();

  assert.deepEqual(delivered(requests), []);
  assert.deepEqual(opened(requests), []);
  assert.deepEqual(acks(requests), []);
});

test("past the limit the lowest envelope ids are forgotten, never the newest", async (t) => {
  timeouts(t);
  const { client, dm, requests } = setup();
  client.e2ee = {
    isEncryptedMessage: () => false,
    isPlainConversation: () => true,
  } as never;

  // The newest first, then 512 older ones: one too many
  const HIGHEST = "01K8BZZZZZZZZZZZZZZZZZZZZZ";
  const older = (i: number) => "01K8B" + String(i).padStart(21, "0");
  dm.noteEncryptedMessage(HIGHEST, "restored");
  for (let i = 0; i < 512; i++) dm.noteEncryptedMessage(older(i), "restored");

  dm.noteDelivered(HIGHEST);
  t.mock.timers.tick(1500);
  assert.deepEqual(delivered(requests), [], "the newest is still known");

  // The lowest was dropped to make room, so it is no longer refused
  dm.noteDelivered(older(0));
  t.mock.timers.tick(1500);
  assert.deepEqual(
    delivered(requests).map((r) => r.url.split("/").pop()),
    [older(0)],
  );
});

test("stopMessageStatus drops waiting reports, the stored status and every later report", async (t) => {
  timers(t);
  const { client, dm, requests, fire } = setup({ syncUnreads: true });
  mute(client);
  await fire(status(DM, OTHER, true, { delivered_to: M2 }));
  serveUnreads(requests, { [DM]: M1 });
  await fire({ type: "Ready", channels: [wireDm(DM, OTHER, M2)] });
  dm.noteDelivered(M2);

  client.stopMessageStatus();
  assert.equal(client.messageStatusSupported(), false);
  assert.equal(client.channelStatus.size, 0);

  client.reportUnreadDelivered();
  dm.noteOpened();
  await dm.fetchStatus();
  client.flushAcks();
  t.mock.timers.tick(60_000);
  await settle();

  assert.deepEqual(
    requests.filter((r) => !r.url.includes("/sync/unreads")),
    [],
  );
});

test("stopMessageStatus drops a retry still waiting", async (t) => {
  timers(t);
  const { client, dm, requests } = setup();
  const restore = failDelivered(500);
  t.mock.method(console, "warn", noop);

  dm.noteDelivered(M2);
  t.mock.timers.tick(1500);
  await settle();
  restore();
  client.stopMessageStatus();
  t.mock.timers.tick(60_000);
  await settle();

  assert.equal(delivered(requests).length, 1);
});

test("Ready forgets a stored enabled:false, so it no longer holds back delivered", async (t) => {
  timers(t);
  const { client, requests, fire } = setup({ syncUnreads: true });
  await fire(status(DM, OTHER, false));
  serveUnreads(requests, { [DM]: M1 });

  await fire({ type: "Ready", channels: [wireDm(DM, OTHER, M3)] });
  t.mock.timers.tick(1500);

  assert.equal(client.channelStatus.has(DM), false);
  assert.deepEqual(
    delivered(requests).map((r) => r.url.split("/").pop()),
    [M3],
  );
});

/** Hold every request until `release` is called */
function holdRequests(): () => void {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const ok = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    await gate;
    return ok(input as never, init);
  }) as never;
  return release;
}

test("a status read started before a Ready is dropped", async () => {
  const { client, dm, fire, statusReply } = setup();
  await fire(status(DM, OTHER, true, { delivered_to: M2 }));
  const release = holdRequests();
  statusReply.value = { enabled: true, delivered_to: M3 };

  const pending = dm.fetchStatus();
  await settle();
  await fire({ type: "Ready", channels: [wireDm(DM, OTHER, M3)] });
  release();
  await pending;

  assert.deepEqual(client.channelStatus.get(DM), {
    enabled: true,
    deliveredTo: M2,
  });
});

test("reportUnreadDelivered reports once the adapter calls the DM plain, by the server's id", async (t) => {
  timeouts(t);
  const { client, dm, requests, fire } = setup({ syncUnreads: true });
  const flags = { plain: false };
  client.e2ee = {
    isEncryptedMessage: () => false,
    isPlainConversation: () => flags.plain,
  } as never;
  seed(dm);
  serveUnreads(requests, { [DM]: M1 });

  // A native cold start: Ready runs before the adapter knows the DM
  await fire({ type: "Ready", channels: [wireDm(DM, OTHER, M2)] });
  t.mock.timers.tick(60_000);
  assert.deepEqual(delivered(requests), []);

  flags.plain = true;
  client.reportUnreadDelivered();
  client.reportUnreadDelivered();
  t.mock.timers.tick(60_000);

  assert.deepEqual(
    delivered(requests).map((r) => r.url),
    [`${BASE}/channels/${DM}/delivered/${M2}`],
  );
});

test("a block arriving while a status read is in flight drops the reply", async () => {
  const { client, dm, fire, statusReply } = setup();
  const release = holdRequests();
  statusReply.value = { enabled: true, delivered_to: M2 };

  const pending = dm.fetchStatus();
  await settle();
  await fire(relationship(OTHER, "Blocked"));
  release();
  await pending;

  assert.equal(client.channelStatus.has(DM), false);
});

test("fetchStatus with the session user's setting off asks nothing and stores off", async () => {
  const { client, dm, requests, fire } = setup({
    privacy: { message_status: false },
  });
  await fire(status(DM, OTHER, true, { delivered_to: M2 }));

  await dm.fetchStatus();

  assert.deepEqual(requests, []);
  assert.deepEqual(client.channelStatus.get(DM), { enabled: false });
});

test("disableMessageStatus forgets every stored status, and a read in flight with it", async () => {
  const { client, dm, fire, statusReply } = setup();
  await fire(status(DM, OTHER, true, { delivered_to: M2 }));
  const release = holdRequests();
  statusReply.value = { enabled: true, delivered_to: M3 };

  const pending = dm.fetchStatus();
  await settle();
  client.disableMessageStatus();
  assert.equal(client.channelStatus.size, 0);
  release();
  await pending;

  assert.equal(client.channelStatus.size, 0);
});

test("a status read in flight when message status stops stores nothing", async () => {
  const { client, dm, statusReply } = setup();
  const release = holdRequests();
  statusReply.value = { enabled: true, delivered_to: M2 };

  // No entry yet, so stopping has nothing to clear or count here
  const pending = dm.fetchStatus();
  await settle();
  client.stopMessageStatus();
  release();
  await pending;

  assert.equal(client.channelStatus.has(DM), false);
});

// The opened bound (noteOpened(upTo))

/** Opened ids sent so far */
function openedIds(requests: Request[]): (string | undefined)[] {
  return opened(requests).map((r) => r.url.split("/").pop());
}

test("noteOpened(upTo) reports the bound, not the newest message", async (t) => {
  timers(t);
  const { dm, requests, fire } = setup();
  // M4 arrived while the view still showed M3
  await fire(message(M3, OTHER));
  await fire(message(M4, OTHER));
  assert.equal(dm.lastMessageId, M4);

  dm.noteOpened(M3);
  t.mock.timers.tick(1500);

  assert.deepEqual(openedIds(requests), [M3]);
});

test("a bound past the newest message is clamped to it", (t) => {
  timers(t);
  const { dm, requests } = setup();
  assert.equal(dm.lastMessageId, M2);

  dm.noteOpened(M4);
  t.mock.timers.tick(1500);

  assert.deepEqual(openedIds(requests), [M2]);
});

test("a malformed bound sends nothing, never the newest message", async (t) => {
  timers(t);
  const malformed: unknown[] = [
    "not-a-ulid",
    "",
    M1.toLowerCase(),
    `${M1}0`,
    "81K8B000000000000000000011",
    null,
    42,
  ];
  for (const upTo of malformed) {
    const { dm, requests } = setup();
    dm.noteOpened(upTo as never);
    t.mock.timers.tick(60_000);
    await settle();
    assert.deepEqual(requests, [], JSON.stringify(upTo));
  }

  // It reports nothing for its own call; a report already waiting from a
  // well-formed bound still goes, and never moves to the newest message
  const { dm, requests } = setup();
  dm.noteOpened(M1);
  dm.noteOpened("not-a-ulid");
  t.mock.timers.tick(1500);
  assert.deepEqual(openedIds(requests), [M1]);
});

test("noteOpened without a bound reports the newest message as before", (t) => {
  timers(t);
  const { dm, requests } = setup();

  dm.noteOpened(undefined);
  t.mock.timers.tick(1500);
  assert.deepEqual(openedIds(requests), [M2]);
});

test("merged opened calls never report past the last bound", async (t) => {
  timers(t);
  const { dm, requests, fire } = setup();
  await fire(message(M3, OTHER));
  await fire(message(M4, OTHER));

  // Rising bounds in one window: the newest
  dm.noteOpened(M1);
  dm.noteOpened(M3);
  t.mock.timers.tick(1500);
  assert.deepEqual(openedIds(requests), [M3]);

  // A lower bound after a higher one in the same window: pulled back, and
  // with nothing newer than what was sent left, nothing goes
  dm.noteOpened(M4);
  dm.noteOpened(M2);
  t.mock.timers.tick(1500);
  assert.deepEqual(openedIds(requests), [M3]);

  // A newest-message call followed by a bound: the bound
  const second = setup();
  await second.fire(message(M3, OTHER));
  await second.fire(message(M4, OTHER));
  second.dm.noteOpened();
  second.dm.noteOpened(M3);
  t.mock.timers.tick(1500);
  assert.deepEqual(openedIds(second.requests), [M3]);
});
