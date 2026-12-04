/**
 * Guest getters on User and the reading of the `guest` field.
 * Run from the package root with:
 *   node --test --conditions=browser test/guestUser.test.ts
 * Set STOATJS_SRC to an absolute `src/` directory to run against a control
 * tree.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { loadSrc } from "./loadSrc.ts";

const { Client } = await loadSrc<any>("Client.ts");
const { UserPermission, U32_MAX } = await loadSrc<any>(
  "permissions/definitions.ts",
);
const { parseGuestInfo } = await loadSrc<any>("hydration/user.ts");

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

const ME = "01K6E000000000000000000001";
const GUEST = "01K6E000000000000000000002";
const PLAIN = "01K6E000000000000000000003";
const BROKEN = "01K6E000000000000000000004";
const EXPIRES = "2026-12-11T00:00:00.000Z";

function noop(): void {}

function setup(meIsGuest: boolean) {
  globalThis.fetch = (() => new Promise<never>(noop)) as never;
  const client = new Client({ autoReconnect: false }, CONFIG as never);

  client.user = client.users.getOrCreate(ME, {
    _id: ME,
    username: "me",
    discriminator: "0001",
    relationship: "User",
    online: true,
    ...(meIsGuest ? { guest: { expires_at: EXPIRES, server: "S" } } : {}),
  } as never);

  client.users.getOrCreate(GUEST, {
    _id: GUEST,
    username: "guest",
    discriminator: "0002",
    relationship: "Friend",
    online: true,
    guest: { expires_at: EXPIRES, server: "S" },
  } as never);

  client.users.getOrCreate(PLAIN, {
    _id: PLAIN,
    username: "plain",
    discriminator: "0003",
    relationship: "Friend",
    online: true,
  } as never);

  return client;
}

test("a user with the guest key is a guest with an expiry and a server", () => {
  const user = setup(false).users.get(GUEST);
  assert.ok(user);
  assert.equal(user.guest, true);
  assert.ok(user.guestExpiresAt instanceof Date);
  assert.equal(user.guestExpiresAt.getTime(), Date.parse(EXPIRES));
  assert.equal(user.guestExpiresAt.getTime(), 1796947200000);
  assert.equal(user.guestServerId, "S");
});

test("a user without the guest key is not a guest", () => {
  const user = setup(false).users.get(PLAIN);
  assert.ok(user);
  assert.equal(user.guest, false);
  assert.equal(user.guestExpiresAt, undefined);
  assert.equal(user.guestServerId, undefined);
});

function withGuestField(raw: unknown) {
  return setup(false).users.getOrCreate(BROKEN, {
    _id: BROKEN,
    username: "broken",
    discriminator: "0004",
    relationship: "Friend",
    online: true,
    guest: raw,
  } as never);
}

// A malformed field must never make a guest look like a full account
for (const raw of [true, "yes", 1, []]) {
  test(`guest: ${JSON.stringify(raw)} is a guest without details`, () => {
    assert.deepEqual(parseGuestInfo(raw), {});

    const user = withGuestField(raw);
    assert.equal(user.guest, true);
    assert.equal(user.guestExpiresAt, undefined);
    assert.equal(user.guestServerId, undefined);
    // and the guest rules apply to them
    assert.equal(user.permission, UserPermission.Access);
  });
}

for (const raw of [false, null]) {
  test(`guest: ${JSON.stringify(raw)} is not a guest`, () => {
    assert.equal(parseGuestInfo(raw), undefined);

    const user = withGuestField(raw);
    assert.equal(user.guest, false);
    assert.equal(user.guestExpiresAt, undefined);
    assert.equal(user.guestServerId, undefined);
  });
}

test("an absent guest value is not a guest", () => {
  assert.equal(parseGuestInfo(undefined), undefined);
});

test("nobody gets SendMessage toward a guest, Access stays", () => {
  const client = setup(false);
  // control: the same relationship toward an ordinary user gives everything
  assert.equal(client.users.get(PLAIN).permission, U32_MAX);
  const permission = client.users.get(GUEST).permission;
  assert.equal(permission & UserPermission.SendMessage, 0);
  assert.equal(permission, UserPermission.Access);
});

test("a guest session user gets nothing toward any other user", () => {
  const client = setup(true);
  assert.equal(client.user.guest, true);
  assert.equal(client.users.get(PLAIN).permission, 0);
  assert.equal(client.users.get(GUEST).permission, 0);
});

test("a guest session user keeps full permission toward themself", () => {
  const normal = setup(false).user.permission;
  assert.equal(normal, U32_MAX);
  const client = setup(true);
  assert.equal(client.user.guest, true);
  assert.equal(client.user.permission, normal);
  assert.equal(client.user.permission, U32_MAX);
});

test("a normal user toward a guest has Access at most, no SendMessage", () => {
  const client = setup(false);
  assert.equal(client.user.guest, false);
  const permission = client.users.get(GUEST).permission;
  assert.equal(permission & ~UserPermission.Access, 0);
  assert.equal(permission & UserPermission.SendMessage, 0);
  assert.notEqual(UserPermission.SendMessage, 0);
});
