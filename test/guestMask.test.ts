/**
 * Guest step of the permission calculator (guest access, slice G4, lane S-calc).
 *
 * A temporary guest is restricted to GUEST_MASK as the last step of the
 * calculus, and gets nothing at all outside the text and voice channels of
 * a server: no saved messages, DMs, groups, forum channels, threads or forum
 * posts, no mature or protected channels, and no channel of a mature server.
 * This is the backend's `is_channel_closed_to_guests`. Everyone else gets
 * exactly what they got before.
 *
 * Run from the package root:
 *
 *   node --test --conditions=browser test/guestMask.test.ts
 *
 * Set `STOATJS_SRC` to another `src/` tree (with a sibling `node_modules`
 * symlink) to run the same cases against a known-bad control. Set
 * `G4S_CALC_DUMP` to a file path to write every non-guest result there, for
 * comparing two trees.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";

import { loadSrc } from "./loadSrc.ts";

type ClientModule = typeof import("../src/Client.ts");
type CalcModule = typeof import("../src/permissions/calculator.ts");
type DefsModule = typeof import("../src/permissions/definitions.ts");
type StoatClient = InstanceType<ClientModule["Client"]>;

const { Client } = await loadSrc<ClientModule>("Client.ts");
const { calculatePermission, bitwiseAndEq } = await loadSrc<CalcModule>(
  "permissions/calculator.ts",
);
const {
  Permission,
  GUEST_MASK,
  ALLOW_IN_TIMEOUT,
  DEFAULT_PERMISSION_SERVER,
  DEFAULT_PERMISSION_DIRECT_MESSAGE,
} = await loadSrc<DefsModule>("permissions/definitions.ts");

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

// Users: the session user, the server owner, a second guest and a second
// ordinary member (both for the `options.member` path)
const ME = "01K6G000000000000000000001";
const OWNER = "01K6G000000000000000000002";
const GUEST2 = "01K6G000000000000000000003";
const NORMAL2 = "01K6G000000000000000000004";
// A member of S whose user object is never loaded
const UNCACHED = "01K6G00000000000000000000M";

// Server S and its channels
const S = "01K6G000000000000000000005";
const TEXT = "01K6G000000000000000000006";
const VOICE = "01K6G000000000000000000007";
const MATURE = "01K6G000000000000000000008";
const FORUM = "01K6G000000000000000000009";
const PROT = "01K6G00000000000000000000A";
const PINNED = "01K6G00000000000000000000B";
const BOOSTED = "01K6G00000000000000000000C";
const THREAD = "01K6G00000000000000000000D";
const POST = "01K6G00000000000000000000E";
const ROLE = "01K6G00000000000000000000F";

// Channels outside any server
const DM = "01K6G00000000000000000000G";
const GROUP = "01K6G00000000000000000000H";
const MY_GROUP = "01K6G00000000000000000000J";
const SAVED = "01K6G00000000000000000000K";

const P = Permission;

// Written out here, not read from GUEST_MASK, so a mask that drifts in
// definitions.ts fails the first case instead of moving the expectations
const MASK =
  P.ViewChannel |
  P.ReadMessageHistory |
  P.Connect |
  P.Speak |
  P.Listen |
  P.SendMessage |
  P.React;

// What an ordinary member gets, plus three bits a guest must never keep
const SERVER_DEFAULT =
  BigInt(DEFAULT_PERMISSION_SERVER) | P.Video | P.UploadFiles | P.ManageChannel;

// A role held by the session user, and overrides on the BOOSTED channel,
// each granting something outside the mask
const ROLE_ALLOW = P.KickMembers | P.MentionEveryone;
const CHANNEL_DEFAULT_ALLOW = P.Masquerade;
const CHANNEL_ROLE_ALLOW = P.ManageMessages | P.ManageWebhooks;

const OUTSIDE_MASK: [string, bigint][] = [
  ["Video", P.Video],
  ["UploadFiles", P.UploadFiles],
  ["ManageChannel", P.ManageChannel],
  ["Masquerade", P.Masquerade],
  ["SendEmbeds", P.SendEmbeds],
  ["InviteOthers", P.InviteOthers],
  ["KickMembers", P.KickMembers],
  ["MentionEveryone", P.MentionEveryone],
  ["ManageMessages", P.ManageMessages],
  ["ManageWebhooks", P.ManageWebhooks],
];

const FUTURE = "2099-01-01T00:00:00.000Z";

type Options = {
  /** Whether the session user is a guest */
  guest: boolean;
  /** Who owns server S */
  owner?: string;
  /** Whether the session user's member row carries a timeout */
  timeout?: boolean;
  /** Whether the session user is privileged */
  privileged?: boolean;
  /**
   * The `nsfw` key of server S. Left out, the key is not sent at all, which
   * is what the backend does for a server that is not mature.
   */
  matureServer?: boolean;
};

function noop(): void {}

/**
 * A fresh offline client. Every case builds its own, from the same objects;
 * the only differences are the ones named in `options`.
 */
function setup(options: Options): StoatClient {
  globalThis.fetch = (() => new Promise<never>(noop)) as never;

  const owner = options.owner ?? OWNER;
  const client = new Client({ autoReconnect: false }, CONFIG as never);

  const me: Record<string, unknown> = {
    _id: ME,
    username: "me",
    discriminator: "0001",
    relationship: "User",
    online: true,
  };
  // The non-guest case has no `guest` key at all, as on the wire
  if (options.guest) me.guest = { expires_at: FUTURE, server: S };
  if (options.privileged) me.privileged = true;
  client.user = client.users.getOrCreate(ME, me as never);

  client.users.getOrCreate(OWNER, {
    _id: OWNER,
    username: "owner",
    discriminator: "0002",
    relationship: "None",
    online: true,
  } as never);
  client.users.getOrCreate(GUEST2, {
    _id: GUEST2,
    username: "guest2",
    discriminator: "0003",
    relationship: "None",
    online: true,
    guest: { expires_at: FUTURE, server: S },
  } as never);
  client.users.getOrCreate(NORMAL2, {
    _id: NORMAL2,
    username: "normal2",
    discriminator: "0004",
    relationship: "None",
    online: true,
  } as never);

  const plain = { channel_type: "TextChannel", server: S };
  client.channels.getOrCreate(TEXT, {
    ...plain,
    _id: TEXT,
    name: "general",
  } as never);
  client.channels.getOrCreate(VOICE, {
    ...plain,
    _id: VOICE,
    name: "voice",
    voice: {},
  } as never);
  client.channels.getOrCreate(MATURE, {
    ...plain,
    _id: MATURE,
    name: "mature",
    nsfw: true,
  } as never);
  client.channels.getOrCreate(FORUM, {
    _id: FORUM,
    channel_type: "Forum",
    server: S,
    name: "forum",
  } as never);
  client.channels.getOrCreate(PROT, {
    ...plain,
    _id: PROT,
    name: "protected",
    protected: true,
  } as never);
  client.channels.getOrCreate(PINNED, {
    ...plain,
    _id: PINNED,
    name: "pinned-protected",
  } as never);
  client.channels.getOrCreate(BOOSTED, {
    ...plain,
    _id: BOOSTED,
    name: "boosted",
    default_permissions: { a: Number(CHANNEL_DEFAULT_ALLOW), d: 0 },
    role_permissions: { [ROLE]: { a: Number(CHANNEL_ROLE_ALLOW), d: 0 } },
  } as never);

  const server: Record<string, unknown> = {
    _id: S,
    owner,
    name: "s",
    channels: [TEXT, VOICE, MATURE, FORUM, PROT, PINNED, BOOSTED],
    roles: {
      [ROLE]: {
        name: "role",
        permissions: { a: Number(ROLE_ALLOW), d: 0 },
        rank: 1,
      },
    },
    default_permissions: Number(SERVER_DEFAULT),
  };
  // The ordinary case has no `nsfw` key at all, as on the wire
  if (options.matureServer !== undefined) server.nsfw = options.matureServer;
  client.servers.getOrCreate(S, server as never);

  client.channels.getOrCreate(THREAD, {
    _id: THREAD,
    channel_type: "Thread",
    server: S,
    parent_channel: TEXT,
    name: "thread",
    creator: OWNER,
  } as never);
  client.channels.getOrCreate(POST, {
    _id: POST,
    channel_type: "Thread",
    server: S,
    parent_channel: FORUM,
    name: "post",
    creator: OWNER,
  } as never);

  client.channels.getOrCreate(DM, {
    _id: DM,
    channel_type: "DirectMessage",
    active: true,
    recipients: [ME, OWNER],
  } as never);
  client.channels.getOrCreate(GROUP, {
    _id: GROUP,
    channel_type: "Group",
    name: "group",
    owner: OWNER,
    recipients: [ME, OWNER],
  } as never);
  client.channels.getOrCreate(MY_GROUP, {
    _id: MY_GROUP,
    channel_type: "Group",
    name: "my group",
    owner: ME,
    recipients: [ME, OWNER],
  } as never);
  client.channels.getOrCreate(SAVED, {
    _id: SAVED,
    channel_type: "SavedMessages",
    user: ME,
  } as never);

  // Held by this device only: the server never said `protected`
  client.protectedPins.add(PINNED);

  const myRow: Record<string, unknown> = {
    _id: { server: S, user: ME },
    joined_at: "2026-01-01T00:00:00.000Z",
    roles: [ROLE],
  };
  if (options.timeout) myRow.timeout = FUTURE;
  client.serverMembers.getOrCreate({ server: S, user: ME }, myRow as never);
  for (const user of [GUEST2, NORMAL2, UNCACHED]) {
    client.serverMembers.getOrCreate({ server: S, user }, {
      _id: { server: S, user },
      joined_at: "2026-01-01T00:00:00.000Z",
      roles: [],
    } as never);
  }

  // Hydration drops a misspelled key with only a console.debug, so check the
  // seed landed before any case relies on it
  assert.equal(client.user?.id, ME);
  assert.equal(client.user?.guest, options.guest, "session user guest flag");
  assert.equal(
    client.user?.privileged === true,
    options.privileged === true,
    "session user privileged flag",
  );
  assert.equal(client.users.get(GUEST2)?.guest, true, "GUEST2 guest flag");
  assert.equal(client.users.get(NORMAL2)?.guest, false, "NORMAL2 guest flag");
  assert.equal(client.users.get(UNCACHED), undefined, "UNCACHED has no user");
  assert.equal(client.servers.get(S)?.ownerId, owner, "server owner");
  // Undefined, not false, when the key was not sent: hydration stores
  // nothing for a missing key. The guest step has to open on both.
  assert.equal(
    client.servers.get(S)?.mature,
    options.matureServer,
    "server mature flag",
  );
  assert.equal(
    BigInt(client.servers.get(S)!.defaultPermissions),
    SERVER_DEFAULT,
    "server default permissions",
  );
  for (const id of [TEXT, VOICE, MATURE, PROT, PINNED, BOOSTED]) {
    assert.equal(client.channels.get(id)?.type, "TextChannel", `${id} type`);
    assert.equal(client.channels.get(id)?.serverId, S, `${id} server`);
  }
  assert.equal(client.channels.get(FORUM)?.type, "Forum");
  assert.equal(client.channels.get(THREAD)?.type, "Thread");
  assert.equal(client.channels.get(THREAD)?.parent?.id, TEXT);
  assert.equal(client.channels.get(POST)?.type, "Thread");
  assert.equal(client.channels.get(POST)?.parent?.id, FORUM);
  assert.equal(client.channels.get(DM)?.type, "DirectMessage");
  assert.equal(client.channels.get(GROUP)?.type, "Group");
  assert.equal(client.channels.get(MY_GROUP)?.ownerId, ME);
  assert.equal(client.channels.get(SAVED)?.type, "SavedMessages");
  assert.equal(client.channels.get(MATURE)?.mature, true, "MATURE is mature");
  assert.ok(!client.channels.get(TEXT)?.mature, "TEXT is not mature");
  assert.equal(client.isProtectedChannel(PROT), true, "PROT protected");
  assert.equal(client.isProtectedChannel(PINNED), true, "PINNED protected");
  assert.equal(client.isProtectedChannel(TEXT), false, "TEXT not protected");
  assert.ok(
    client.channels.get(BOOSTED)?.defaultPermissions,
    "BOOSTED default",
  );
  assert.ok(
    client.channels.get(BOOSTED)?.rolePermissions?.[ROLE],
    "BOOSTED role override",
  );
  const row = client.serverMembers.getByKey({ server: S, user: ME });
  assert.deepEqual(row?.roles, [ROLE], "own member row roles");
  assert.equal(
    !!row?.timeout && row.timeout > new Date(),
    options.timeout === true,
    "own member row timeout",
  );

  return client;
}

function channelPerm(client: StoatClient, id: string): bigint {
  return calculatePermission(client, client.channels.get(id)!);
}

function serverPerm(client: StoatClient): bigint {
  return calculatePermission(client, client.servers.get(S)!);
}

function assertNothingOutsideMask(perm: bigint, where: string): void {
  assert.equal(perm & ~MASK, 0n, `${where}: bits outside the mask`);
  for (const [name, bit] of OUTSIDE_MASK) {
    assert.equal(bitwiseAndEq(perm, bit), false, `${where}: ${name}`);
  }
}

// What the unmasked calculus gives the session user (member with ROLE)
const SERVER_BASE = SERVER_DEFAULT | ROLE_ALLOW;
const BOOSTED_BASE = SERVER_BASE | CHANNEL_DEFAULT_ALLOW | CHANNEL_ROLE_ALLOW;
// And a member with no roles
const SERVER_BASE_NO_ROLE = SERVER_DEFAULT;

test("0 the mask is the seven bits of the plan, and the seed has bits outside it", () => {
  assert.equal(typeof GUEST_MASK, "bigint");
  assert.equal(GUEST_MASK, MASK);
  for (const [name, bit] of OUTSIDE_MASK) {
    assert.equal(typeof bit, "bigint", name);
    assert.equal(MASK & bit, 0n, `${name} is outside the mask`);
  }
  // Every mask bit is in the server default, so `& MASK` below is the whole
  // mask and a dropped bit cannot hide
  assert.equal(SERVER_DEFAULT & MASK, MASK);
  for (const bit of [P.Video, P.UploadFiles, P.ManageChannel, P.SendEmbeds]) {
    assert.equal(SERVER_DEFAULT & bit, bit);
  }
});

test("1 guest: a text channel gives the masked result, with SendMessage and React", () => {
  const client = setup({ guest: true });
  const perm = channelPerm(client, TEXT);
  assert.equal(perm, SERVER_BASE & MASK);
  assert.equal(perm, MASK);
  assert.ok(bitwiseAndEq(perm, P.SendMessage), "SendMessage");
  assert.ok(bitwiseAndEq(perm, P.React), "React");
  assert.ok(bitwiseAndEq(perm, P.ViewChannel, P.ReadMessageHistory), "read");
  assertNothingOutsideMask(perm, "text");
});

test("2 guest: a voice channel gives the masked result, with Connect, Speak and Listen but no Video", () => {
  const client = setup({ guest: true });
  const perm = channelPerm(client, VOICE);
  assert.equal(perm, MASK);
  assert.ok(bitwiseAndEq(perm, P.Connect, P.Speak, P.Listen), "voice bits");
  assertNothingOutsideMask(perm, "voice");
});

test("3 guest: a forum channel gives nothing", () => {
  const client = setup({ guest: true });
  assert.equal(channelPerm(client, FORUM), 0n);
  // The control: the same forum is visible to an ordinary member
  assert.equal(channelPerm(setup({ guest: false }), FORUM), SERVER_BASE);
});

test("4 guest: role and channel overrides cannot add anything outside the mask", () => {
  const client = setup({ guest: true });
  const perm = channelPerm(client, BOOSTED);
  assert.equal(perm, BOOSTED_BASE & MASK);
  assertNothingOutsideMask(perm, "boosted");
});

test("5 guest: the server target is masked", () => {
  const client = setup({ guest: true });
  const perm = serverPerm(client);
  assert.equal(perm, SERVER_BASE & MASK);
  assertNothingOutsideMask(perm, "server");
});

test("6 guest: a mature channel gives nothing", () => {
  const client = setup({ guest: true });
  assert.equal(channelPerm(client, MATURE), 0n);
});

test("7a guest: a protected channel gives nothing", () => {
  const client = setup({ guest: true });
  assert.equal(channelPerm(client, PROT), 0n);
});

test("7b guest: a channel only this device holds protected gives nothing", () => {
  const client = setup({ guest: true });
  assert.equal(channelPerm(client, PINNED), 0n);
});

test("8a guest: a thread gives nothing, though its parent is visible", () => {
  const client = setup({ guest: true });
  assert.notEqual(channelPerm(client, TEXT), 0n, "parent");
  assert.equal(channelPerm(client, THREAD), 0n);
});

test("8b guest: a forum post gives nothing, and neither does its forum", () => {
  const client = setup({ guest: true });
  assert.equal(channelPerm(client, FORUM), 0n, "parent");
  assert.equal(channelPerm(client, POST), 0n);
});

test("9a guest: a DM gives nothing", () => {
  const client = setup({ guest: true });
  assert.equal(channelPerm(client, DM), 0n);
});

test("9b guest: a group gives nothing", () => {
  const client = setup({ guest: true });
  assert.equal(channelPerm(client, GROUP), 0n);
});

test("9c guest: a group the guest owns gives nothing", () => {
  const client = setup({ guest: true });
  assert.equal(channelPerm(client, MY_GROUP), 0n);
});

test("9d guest: saved messages give nothing", () => {
  const client = setup({ guest: true });
  assert.equal(channelPerm(client, SAVED), 0n);
});

test("10 not a guest: the same objects without the `guest` key give the unmasked values", () => {
  const client = setup({ guest: false });
  assert.equal(serverPerm(client), SERVER_BASE, "server");
  for (const id of [TEXT, VOICE, FORUM, MATURE, PROT, PINNED]) {
    assert.equal(channelPerm(client, id), SERVER_BASE, id);
  }
  assert.equal(channelPerm(client, BOOSTED), BOOSTED_BASE, "boosted");
  assert.equal(channelPerm(client, THREAD), SERVER_BASE, "thread");
  assert.equal(channelPerm(client, POST), SERVER_BASE, "post");
  assert.equal(channelPerm(client, SAVED), P.GrantAllSafe, "saved");
  assert.equal(channelPerm(client, MY_GROUP), P.GrantAllSafe, "my group");
  assert.equal(
    BigInt(channelPerm(client, GROUP)),
    BigInt(DEFAULT_PERMISSION_DIRECT_MESSAGE),
    "group",
  );
  assert.notEqual(BigInt(channelPerm(client, DM)), 0n, "dm");
  for (const bit of [P.Video, P.UploadFiles, P.ManageChannel]) {
    assert.ok(bitwiseAndEq(channelPerm(client, TEXT), bit));
  }
});

test("11 not a guest: owner, privileged and timeout results are the old ones", () => {
  const owner = setup({ guest: false, owner: ME });
  assert.equal(serverPerm(owner), P.GrantAllSafe, "owner server");
  assert.equal(channelPerm(owner, TEXT), P.GrantAllSafe, "owner text");
  assert.equal(channelPerm(owner, MATURE), P.GrantAllSafe, "owner mature");
  assert.equal(channelPerm(owner, THREAD), P.GrantAllSafe, "owner thread");

  const privileged = setup({ guest: false, privileged: true });
  assert.equal(serverPerm(privileged), P.GrantAllSafe, "privileged server");
  assert.equal(channelPerm(privileged, DM), P.GrantAllSafe, "privileged dm");

  const timedOut = setup({ guest: false, timeout: true });
  assert.equal(
    serverPerm(timedOut),
    BigInt(ALLOW_IN_TIMEOUT),
    "timeout server",
  );
  assert.equal(
    channelPerm(timedOut, TEXT),
    BigInt(ALLOW_IN_TIMEOUT),
    "timeout text",
  );
  assert.equal(
    channelPerm(timedOut, THREAD),
    BigInt(ALLOW_IN_TIMEOUT),
    "timeout thread",
  );
});

test("12 a guest who owns the server still gets only the mask", () => {
  const client = setup({ guest: true, owner: ME });
  assert.equal(serverPerm(client), MASK, "server");
  assert.equal(channelPerm(client, TEXT), MASK, "text");
  assert.equal(channelPerm(client, VOICE), MASK, "voice");
  assert.equal(channelPerm(client, FORUM), 0n, "forum");
  assert.equal(channelPerm(client, MATURE), 0n, "mature");
  assert.equal(channelPerm(client, PROT), 0n, "protected");
  assert.equal(channelPerm(client, THREAD), 0n, "thread");
});

test("13 a privileged guest still gets only the mask", () => {
  const client = setup({ guest: true, privileged: true });
  assert.equal(serverPerm(client), MASK, "server");
  assert.equal(channelPerm(client, TEXT), MASK, "text");
  assert.equal(channelPerm(client, MATURE), 0n, "mature");
  assert.equal(channelPerm(client, THREAD), 0n, "thread");
  assert.equal(channelPerm(client, DM), 0n, "dm");
  assert.equal(channelPerm(client, SAVED), 0n, "saved");
});

test("14 a timed-out guest gets ViewChannel and ReadMessageHistory only", () => {
  const client = setup({ guest: true, timeout: true });
  const readOnly = P.ViewChannel | P.ReadMessageHistory;
  assert.equal(serverPerm(client), readOnly, "server");
  assert.equal(channelPerm(client, TEXT), readOnly, "text");
  assert.equal(channelPerm(client, VOICE), readOnly, "voice");
  assert.equal(channelPerm(client, BOOSTED), readOnly, "boosted");
  assert.equal(channelPerm(client, MATURE), 0n, "mature");
  assert.equal(channelPerm(client, THREAD), 0n, "thread");
});

test("15 options.member: a guest member is masked when an ordinary user asks", () => {
  const client = setup({ guest: false });
  const member = client.serverMembers.getByKey({ server: S, user: GUEST2 })!;
  assert.equal(member.user?.guest, true);
  const as = { member };
  const server = client.servers.get(S)!;
  const channel = (id: string) => client.channels.get(id)!;
  assert.equal(
    calculatePermission(client, server, as),
    SERVER_BASE_NO_ROLE & MASK,
    "server",
  );
  assert.equal(calculatePermission(client, channel(TEXT), as), MASK, "text");
  assert.equal(
    calculatePermission(client, channel(BOOSTED), as),
    (SERVER_BASE_NO_ROLE | CHANNEL_DEFAULT_ALLOW) & MASK,
    "boosted",
  );
  assert.equal(calculatePermission(client, channel(FORUM), as), 0n, "forum");
  assert.equal(calculatePermission(client, channel(MATURE), as), 0n, "mature");
  assert.equal(calculatePermission(client, channel(PROT), as), 0n, "protected");
  assert.equal(calculatePermission(client, channel(THREAD), as), 0n, "thread");
  assert.equal(calculatePermission(client, channel(POST), as), 0n, "post");
  // The asking user is unaffected
  assert.equal(channelPerm(client, TEXT), SERVER_BASE, "own text");
});

test("16 options.member: an ordinary member is not masked when a guest asks", () => {
  const client = setup({ guest: true });
  const member = client.serverMembers.getByKey({ server: S, user: NORMAL2 })!;
  assert.equal(member.user?.guest, false);
  const as = { member };
  const channel = (id: string) => client.channels.get(id)!;
  assert.equal(
    calculatePermission(client, client.servers.get(S)!, as),
    SERVER_BASE_NO_ROLE,
    "server",
  );
  assert.equal(
    calculatePermission(client, channel(TEXT), as),
    SERVER_BASE_NO_ROLE,
    "text",
  );
  assert.equal(
    calculatePermission(client, channel(MATURE), as),
    SERVER_BASE_NO_ROLE,
    "mature",
  );
  assert.equal(
    calculatePermission(client, channel(THREAD), as),
    SERVER_BASE_NO_ROLE,
    "thread",
  );
  // The asking guest is still masked
  assert.equal(channelPerm(client, TEXT), MASK, "own text");
});

// Every channel of server S, and the two kinds of thread under it
const SERVER_CHANNELS: [string, string][] = [
  ["text", TEXT],
  ["voice", VOICE],
  ["mature", MATURE],
  ["forum", FORUM],
  ["protected", PROT],
  ["pinned", PINNED],
  ["boosted", BOOSTED],
  ["thread", THREAD],
  ["post", POST],
];

test("18a guest: every channel of a mature server gives nothing", () => {
  const cases: [string, Options][] = [
    ["guest", { guest: true, matureServer: true }],
    ["guest owner", { guest: true, matureServer: true, owner: ME }],
    ["privileged guest", { guest: true, matureServer: true, privileged: true }],
    ["timed-out guest", { guest: true, matureServer: true, timeout: true }],
  ];
  for (const [label, options] of cases) {
    const client = setup(options);
    for (const [name, id] of SERVER_CHANNELS) {
      assert.equal(channelPerm(client, id), 0n, `${label}: ${name}`);
    }
  }
  // The control: the same guest in the same server, not marked mature
  assert.equal(channelPerm(setup({ guest: true }), TEXT), MASK, "control");
});

test("18e guest: a server that sends `nsfw: false` is open, like one that sends no key", () => {
  const client = setup({ guest: true, matureServer: false });
  assert.equal(client.servers.get(S)?.mature, false);
  assert.equal(channelPerm(client, TEXT), MASK, "text");
  assert.equal(channelPerm(client, VOICE), MASK, "voice");
  assert.equal(channelPerm(client, FORUM), 0n, "forum");
  assert.equal(channelPerm(client, MATURE), 0n, "mature channel");
});

test("18b guest: the server target of a mature server is masked, as on the backend", () => {
  const client = setup({ guest: true, matureServer: true });
  const perm = serverPerm(client);
  assert.equal(perm, SERVER_BASE & MASK);
  assertNothingOutsideMask(perm, "mature server");
});

test("18c not a guest: a mature server changes nothing", () => {
  const cases: Options[] = [
    { guest: false },
    { guest: false, owner: ME },
    { guest: false, privileged: true },
    { guest: false, timeout: true },
  ];
  for (const options of cases) {
    const plain = setup(options);
    const mature = setup({ ...options, matureServer: true });
    const label = JSON.stringify(options);
    assert.equal(serverPerm(mature), serverPerm(plain), `${label}: server`);
    for (const [name, id] of SERVER_CHANNELS) {
      assert.equal(
        channelPerm(mature, id),
        channelPerm(plain, id),
        `${label}: ${name}`,
      );
    }
  }
  const member = setup({ guest: false, matureServer: true });
  assert.equal(serverPerm(member), SERVER_BASE, "server");
  for (const id of [TEXT, VOICE, FORUM, MATURE, PROT, PINNED, THREAD, POST]) {
    assert.equal(channelPerm(member, id), SERVER_BASE, id);
  }
  assert.equal(channelPerm(member, BOOSTED), BOOSTED_BASE, "boosted");
});

test("18d options.member: a guest member gets nothing in a mature server, an ordinary member is unchanged", () => {
  const client = setup({ guest: false, matureServer: true });
  const guest = client.serverMembers.getByKey({ server: S, user: GUEST2 })!;
  const normal = client.serverMembers.getByKey({ server: S, user: NORMAL2 })!;
  for (const [name, id] of SERVER_CHANNELS) {
    const channel = client.channels.get(id)!;
    assert.equal(guest.getPermissions(channel), 0n, `guest: ${name}`);
    assert.equal(
      normal.getPermissions(channel),
      id === BOOSTED
        ? SERVER_BASE_NO_ROLE | CHANNEL_DEFAULT_ALLOW
        : SERVER_BASE_NO_ROLE,
      `normal: ${name}`,
    );
  }
  assert.equal(
    guest.getPermissions(client.servers.get(S)!),
    SERVER_BASE_NO_ROLE & MASK,
    "guest: server",
  );
});

test("19 options.member: a member whose user is not loaded is not masked", () => {
  const client = setup({ guest: false });
  const member = client.serverMembers.getByKey({ server: S, user: UNCACHED })!;
  assert.equal(member.user, undefined);
  // NORMAL2 is the same member row (no roles) with its user loaded
  const normal = client.serverMembers.getByKey({ server: S, user: NORMAL2 })!;
  const server = client.servers.get(S)!;
  assert.equal(
    calculatePermission(client, server, { member }),
    SERVER_BASE_NO_ROLE,
    "server",
  );
  assert.equal(
    calculatePermission(client, server, { member }),
    calculatePermission(client, server, { member: normal }),
    "server, against a loaded ordinary member",
  );
  for (const [name, id] of SERVER_CHANNELS) {
    const channel = client.channels.get(id)!;
    const perm = calculatePermission(client, channel, { member });
    assert.equal(
      perm,
      id === BOOSTED
        ? SERVER_BASE_NO_ROLE | CHANNEL_DEFAULT_ALLOW
        : SERVER_BASE_NO_ROLE,
      name,
    );
    assert.equal(
      perm,
      calculatePermission(client, channel, { member: normal }),
      `${name}, against a loaded ordinary member`,
    );
  }
  // The same holds when a guest is the one asking
  const asGuest = setup({ guest: true });
  const other = asGuest.serverMembers.getByKey({ server: S, user: UNCACHED })!;
  assert.equal(
    calculatePermission(asGuest, asGuest.channels.get(FORUM)!, {
      member: other,
    }),
    SERVER_BASE_NO_ROLE,
    "a guest asking",
  );
});

test("17 not a guest: dump of every result, for comparing two trees", () => {
  const out: Record<string, string> = {};
  const cases: [string, Options][] = [
    ["member", { guest: false }],
    ["owner", { guest: false, owner: ME }],
    ["privileged", { guest: false, privileged: true }],
    ["timeout", { guest: false, timeout: true }],
  ];
  const channels: [string, string][] = [
    ["text", TEXT],
    ["voice", VOICE],
    ["mature", MATURE],
    ["forum", FORUM],
    ["protected", PROT],
    ["pinned", PINNED],
    ["boosted", BOOSTED],
    ["thread", THREAD],
    ["post", POST],
    ["dm", DM],
    ["group", GROUP],
    ["myGroup", MY_GROUP],
    ["saved", SAVED],
  ];
  for (const [label, options] of cases) {
    const client = setup(options);
    const normal = client.serverMembers.getByKey({ server: S, user: NORMAL2 })!;
    out[`${label}.server`] = String(serverPerm(client));
    out[`${label}.server.asNormal2`] = String(
      calculatePermission(client, client.servers.get(S)!, { member: normal }),
    );
    for (const [name, id] of channels) {
      out[`${label}.${name}`] = String(channelPerm(client, id));
      out[`${label}.${name}.asNormal2`] = String(
        calculatePermission(client, client.channels.get(id)!, {
          member: normal,
        }),
      );
    }
  }
  assert.equal(Object.keys(out).length, 4 * 2 * 14);
  if (process.env.G4S_CALC_DUMP) {
    writeFileSync(process.env.G4S_CALC_DUMP, JSON.stringify(out, null, 2));
  }
});
