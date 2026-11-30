/**
 * `File.expiresAt` is when the server will delete the file, read from the
 * optional `expires_at` on the wire.
 *
 * - An ISO-8601 string gives a `Date` of the same instant.
 * - A file that is not auto-deleted carries no `expires_at`, and then
 *   `expiresAt` is `undefined`. So it is for `null`, an empty string, a
 *   string that is not a date, and anything that is not a string.
 *   `new Date(null)` is 1970 and `new Date(0)` too, so passing the value
 *   straight to `Date` would show such a file as long expired.
 * - Message attachments and the attachments of a forwarded snapshot are both
 *   built through the `File` constructor, so both carry it.
 *
 * Run from the package root:
 *
 *   node --test --conditions=browser test/fileExpiresAt.test.ts
 *
 * To run the same cases against another `src/` tree, such as a known-bad
 * control, set `STOATJS_SRC` to its absolute path (see loadSrc.ts).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { loadSrc } from "./loadSrc.ts";

type ClientModule = typeof import("../src/Client.ts");
type FileModule = typeof import("../src/classes/File.ts");
type StoatClient = InstanceType<ClientModule["Client"]>;

const { Client } = await loadSrc<ClientModule>("Client.ts");
const { File } = await loadSrc<FileModule>("classes/File.ts");

// Passing a configuration stops the constructor fetching `/` for one
const CONFIG = {
  revolt: "test",
  features: {
    autumn: { enabled: true, url: "https://cdn.test" },
    january: { enabled: false, url: "" },
  },
  ws: "ws://127.0.0.1:9",
  app: "",
  vapid: "",
  build: {},
};

const OTHER = "01K7F000000000000000000002";
const CHANNEL = "01K7F000000000000000000003";
const SOURCE = "01K7F000000000000000000004";
const MESSAGE = "01K7F000000000000000000005";
const FILE = "01K7F000000000000000000006";

const ISO = "2026-03-02T10:16:00.000Z";
const INSTANT = Date.UTC(2026, 2, 2, 10, 16, 0, 0);

/** A wire file, with `extra` laid over it. */
function wire(extra: Record<string, unknown> = {}) {
  return {
    _id: FILE,
    tag: "attachments",
    filename: "notes.txt",
    metadata: { type: "Text" },
    content_type: "text/plain",
    size: 2048,
    ...extra,
  };
}

function setup(): StoatClient {
  return new Client({ autoReconnect: false }, CONFIG as never);
}

function build(extra: Record<string, unknown> = {}) {
  return new File(setup(), wire(extra) as never);
}

test("an ISO string gives a Date of the same instant", () => {
  const file = build({ expires_at: ISO });

  assert.equal(file.expiresAt instanceof Date, true);
  assert.equal(file.expiresAt!.getTime(), INSTANT);
  assert.equal(file.expiresAt!.toISOString(), ISO);
});

test("an ISO string with an offset gives the same instant", () => {
  const file = build({ expires_at: "2026-03-02T12:16:00+02:00" });

  assert.equal(file.expiresAt!.getTime(), INSTANT);
});

test("a file without expires_at has no expiresAt", () => {
  const file = build();

  assert.equal(file.expiresAt, undefined);
});

test("null gives undefined, not 1970", () => {
  const file = build({ expires_at: null });

  assert.equal(file.expiresAt, undefined);
});

test("an empty string gives undefined", () => {
  assert.equal(build({ expires_at: "" }).expiresAt, undefined);
});

test("a string that is not a date gives undefined", () => {
  assert.equal(build({ expires_at: "garbage" }).expiresAt, undefined);
});

test("a value that is not a string gives undefined", () => {
  for (const value of [0, INSTANT, true, {}, [ISO], undefined]) {
    assert.equal(
      build({ expires_at: value }).expiresAt,
      undefined,
      `expires_at: ${JSON.stringify(value)}`,
    );
  }
});

test("the other fields read the same with and without expires_at", () => {
  for (const extra of [
    {},
    { expires_at: ISO },
    { expires_at: null },
    { expires_at: "garbage" },
  ]) {
    const file = build(extra);

    assert.equal(file.id, FILE);
    assert.equal(file.tag, "attachments");
    assert.equal(file.filename, "notes.txt");
    assert.deepEqual(file.metadata, { type: "Text" });
    assert.equal(file.contentType, "text/plain");
    assert.equal(file.size, 2048);
    assert.equal(file.humanReadableSize, "2.05 KB");
    assert.equal(file.isSpoiler, false);
    assert.equal(file.previewUrl, `https://cdn.test/attachments/${FILE}`);
    assert.equal(
      file.originalUrl,
      `https://cdn.test/attachments/${FILE}/original`,
    );
    assert.equal(file.createFileURL(), `https://cdn.test/attachments/${FILE}`);
  }
});

test("a message attachment and a forwarded attachment carry expiresAt", () => {
  const client = setup();
  const second = "01K7F000000000000000000007";

  const message = client.messages.getOrCreate(MESSAGE, {
    _id: MESSAGE,
    channel: CHANNEL,
    author: OTHER,
    content: "",
    attachments: [wire({ expires_at: ISO }), wire({ _id: second })],
    forwarded: {
      message_id: SOURCE,
      channel_id: CHANNEL,
      author_id: OTHER,
      original_sent_at: "2026-02-01T00:00:00.000Z",
      attachments: [
        wire({ expires_at: ISO }),
        wire({ _id: second, expires_at: null }),
      ],
    },
  } as never);

  const own = message.attachments!;
  assert.deepEqual(
    own.map((file) => file.id),
    [FILE, second],
  );
  assert.equal(own[0].expiresAt!.getTime(), INSTANT);
  assert.equal(own[1].expiresAt, undefined);

  const forwarded = message.forwarded!.attachments!;
  assert.deepEqual(
    forwarded.map((file) => file.id),
    [FILE, second],
  );
  assert.equal(forwarded[0].expiresAt!.getTime(), INSTANT);
  assert.equal(forwarded[1].expiresAt, undefined);
});
