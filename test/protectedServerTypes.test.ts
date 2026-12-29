/**
 * The declared shapes of the Protected server routes against what the server
 * sends and takes. The samples are those of the backend's own tests
 * (`protected_server_shapes`, `protected_state_shapes`,
 * `create_protected_channel_round_trips`, and the Text group's
 * `signer_lost` and `join_requests`), each checked by the compiler as a
 * literal of its type: an unknown field, a missing one and another spelling
 * all fail.
 *
 * Run from the package root:
 *
 *   node --test --conditions=browser test/protectedServerTypes.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { SRC_ROOT } from "./loadSrc.ts";

const AT = "2026-10-01T00:00:00.000Z";
const STATE = "ProtectedServerStateData";
const MEMBERS = "ProtectedServerMembersData";
const CREATE = "DataCreateProtectedChannel";

const request = {
  user_id: "01U",
  device_id: "d",
  key_package_ref: "a3ByZWY",
  signature: "c2ln",
  created_at: AT,
  rejoin: true,
};
const seatedChannel = {
  channel_id: "01B",
  list_version: 1,
  self_seated: true,
  pending_removals: [{ user_id: "01U", created_at: AT }],
  pending_device_removals: [],
  join_requests: [],
};
const full = {
  server_id: "01S",
  mode: "protected",
  state: "active",
  slot_cap: 10,
  slots_used: 2,
  device_cap: 4,
  self_seated: true,
  owner_staff: true,
  channels: [
    {
      channel_id: "01A",
      group_id: "aa",
      generation: 0,
      epoch: 3,
      list_version: 2,
      self_seated: false,
    },
    seatedChannel,
  ],
};
const lost = (cause: string) => ({
  ...full,
  channels: [
    {
      ...seatedChannel,
      signer_lost: { user_id: "01U", device_id: "e", cause, at: AT },
      pending_device_removals: [
        { user_id: "01U", device_id: "b", created_at: AT },
      ],
      join_requests: [
        { ...request, generation: 1, issued_at: 1_760_000_000_000 },
        request,
      ],
    },
  ],
});
const create = {
  channel_id: "01CHANNEL",
  name: "general",
  protect: {
    seat_list: {
      body: "body",
      signature: "signature",
      signer_device_id: "device",
    },
  },
};

const SAMPLES: [type: string, sample: unknown][] = [
  [
    STATE,
    { server_id: "01S", mode: "ordinary", self_seated: false, channels: [] },
  ],
  [
    STATE,
    {
      server_id: "01S",
      mode: "protected",
      slot_cap: 0,
      slots_used: 0,
      self_seated: false,
      owner_staff: false,
    },
  ],
  [STATE, full],
  [
    STATE,
    {
      server_id: "01S",
      mode: "ordinary",
      self_seated: true,
      channels: [],
      unreadable_channels: ["01C"],
    },
  ],
  ...["active", "grace", "frozen", "expired", "terminated", "ending"].map(
    (state): [string, unknown] => [STATE, { ...full, state }],
  ),
  ...["deleting", "deleted"].map((messages): [string, unknown] => [
    STATE,
    { ...full, state: "terminated", messages },
  ]),
  [STATE, lost("device_revoked")],
  [STATE, lost("account_unavailable")],
  [
    MEMBERS,
    {
      slots: [
        { user_id: "01A", channels: ["01CHANNEL"] },
        { user_id: "01B", channels: [], cooldown_until: AT },
      ],
      requests: [{ user_id: "01C", at: AT }],
    },
  ],
  [MEMBERS, { slots: [], requests: [], next_requests: "1-01C" }],
  ["ProtectedChannelReservation", { channel_id: "01CHANNEL", expires_at: AT }],
  [CREATE, create],
  [
    CREATE,
    {
      ...create,
      description: "d",
      nsfw: true,
      protect: {
        seat_list: {
          ...create.protect.seat_list,
          handover: { body: "b", signature: "s" },
          authority: { body: "b", signature: "s" },
        },
        wipe_history: false,
      },
    },
  ],
];

/** The compiler's complaints about each sample as a literal of its type. */
function problems(samples: [type: string, sample: unknown][]): string[][] {
  const declared = fileURLToPath(new URL("lib/protectedServer.ts", SRC_ROOT));
  const file = declared.replace(/protectedServer\.ts$/, "samples.check.ts");
  const lines = samples.map(
    ([type, sample], at) =>
      `const s${at}: T.${type} = ${JSON.stringify(sample)};`,
  );
  const source = [
    'import type * as T from "./protectedServer.ts";',
    ...lines,
  ].join("\n");

  const options: ts.CompilerOptions = {
    strict: true,
    noEmit: true,
    allowImportingTsExtensions: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: [],
  };
  const host = ts.createCompilerHost(options);
  const { getSourceFile, fileExists, readFile } = host;
  host.getSourceFile = (name, target, ...rest) =>
    name === file
      ? ts.createSourceFile(name, source, target)
      : getSourceFile(name, target, ...rest);
  host.fileExists = (name) => name === file || fileExists(name);
  host.readFile = (name) => (name === file ? source : readFile(name));

  const found = samples.map((): string[] => []);
  const program = ts.createProgram([file], options, host);
  for (const problem of ts.getPreEmitDiagnostics(program)) {
    const text = ts.flattenDiagnosticMessageText(problem.messageText, " ");
    const at =
      problem.file?.fileName === file && problem.start !== undefined
        ? problem.file.getLineAndCharacterOfPosition(problem.start).line - 1
        : -1;
    assert.ok(found[at], `outside the samples: ${text}`);
    found[at].push(text);
  }
  return found;
}

test("every sample of the backend's tests fits its declared type", () => {
  // Control: any of the unions with its old spelling, or a field renamed
  for (const [at, found] of problems(SAMPLES).entries()) {
    assert.deepEqual(found, [], `${SAMPLES[at][0]} #${at}`);
  }
});

test("another spelling, an unknown field and a missing one don't fit", () => {
  // Without this the case above could pass by checking nothing
  const wrong: [string, unknown][] = [
    [STATE, { ...full, mode: "Protected" }],
    [STATE, { ...full, state: "Active" }],
    [STATE, lost("DeviceRevoked")],
    [STATE, { ...full, seats: 1 }],
    [STATE, { server_id: "01S", mode: "ordinary" }],
    [MEMBERS, { slots: [] }],
    [CREATE, { ...create, protect: {} }],
  ];
  for (const [at, found] of problems(wrong).entries()) {
    assert.equal(found.length, 1, `${at}: ${found.join("; ")}`);
  }
});
