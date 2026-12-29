/**
 * Every method of the SDK that writes to the server is either checked
 * against Protected servers before its request, or listed below with the
 * reason it doesn't have to be. A new write method fails here until it is
 * one or the other.
 *
 * The sources are parsed, not searched: a write is a call that names a
 * method other than GET (`api.post(...)`, `apiReq("PUT", ...)`,
 * `fetch(url, { method: "POST" })`, a method handed on as a variable), and
 * a check is a call of one of the guards BEFORE that call in the same
 * method. Comments and unused helpers therefore don't count.
 *
 * Run from the package root:
 *
 *   node --test --conditions=browser test/plainWriteScan.test.ts
 *
 * To scan another `src/` tree, set `STOATJS_SRC` (see loadSrc.ts).
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { SRC_ROOT } from "./loadSrc.ts";

/** Calls that check a plain write. */
const GUARDS = new Set([
  "#guardPlainWrite",
  "#guardQuery",
  "#plainWriteAllowed",
  "guardPlainWrite",
  "guardPlainServerWrite",
]);

/** Methods that must be checked: they carry readable content. */
const GUARDED = [
  "classes/CalendarEvent.ts CalendarEvent.edit",
  "classes/Channel.ts Channel.createInteraction",
  "classes/Channel.ts Channel.createPoll",
  "classes/Channel.ts Channel.createPost",
  "classes/Channel.ts Channel.createSoftRes",
  "classes/Channel.ts Channel.createThread",
  "classes/Channel.ts Channel.createWebhook",
  "classes/Channel.ts Channel.crosspostMessage",
  "classes/Channel.ts Channel.follow",
  "classes/Channel.ts Channel.interactWithMessage",
  "classes/Channel.ts Channel.scheduleMessage",
  "classes/Channel.ts Channel.search",
  "classes/Channel.ts Channel.searchWithUsers",
  "classes/Channel.ts Channel.sendAnnotation",
  "classes/Channel.ts Channel.sendCaption",
  "classes/Channel.ts Channel.sendMessage",
  "classes/Channel.ts Channel.startWatch",
  "classes/Channel.ts Channel.updateWatch",
  "classes/Interaction.ts respondToInteraction",
  "classes/Message.ts Message.edit",
  "classes/Message.ts Message.editSoftRes",
  "classes/Message.ts Message.forwardTo",
  "classes/Message.ts Message.reserveSoftRes",
  "classes/Message.ts Message.votePoll",
  "Client.ts Client.uploadFile",
  "collections/EventCollection.ts EventCollection.createForServer",
  "collections/EventCollection.ts EventCollection.importLegacy",
];

const NO_CONTENT = "ids and settings, no written content";
const SETTINGS = "names, topics, pictures and permissions, which stay readable";
const ACCOUNT = "the person's own account, not a server";
const BOT = "a bot of the person's own, not a server";
const CARRIER = "sends what its callers hand it; each caller is listed";
const REMOVES = "only takes something away";
const NEW_SERVER = "makes a new, ordinary server";
const REASON = "a moderation reason, for the audit log its owner reads";

/** Methods that need no check, and why. */
const UNGUARDED: Record<string, string> = {
  "Client.ts Client.#apiReq": CARRIER,
  "Client.ts Client.#passkeySessionReq": CARRIER,
  "Client.ts Client.clearEncryptedDmMark": ACCOUNT,
  "Client.ts Client.importDiscordStickers": SETTINGS,
  "Client.ts Client.importDiscordTemplate": NEW_SERVER,
  "Client.ts Client.importServer": NEW_SERVER,
  "Client.ts Client.login": ACCOUNT,
  "Client.ts Client.logout": ACCOUNT,
  "Client.ts Client.passkeyLoginStart": ACCOUNT,
  "Client.ts Client.passkeyRecoverSend": ACCOUNT,
  "Client.ts Client.passkeyRecoverStart": ACCOUNT,
  "Client.ts Client.passkeySignupCode": ACCOUNT,
  "Client.ts Client.passkeySignupOptions": ACCOUNT,
  "Client.ts Client.passkeySignupResend": ACCOUNT,
  "Client.ts Client.passkeySignupStart": ACCOUNT,
  "Client.ts Client.passkeys.assertStart": ACCOUNT,
  "Client.ts Client.passkeys.registerFinish": ACCOUNT,
  "Client.ts Client.passkeys.registerStart": ACCOUNT,
  "Client.ts Client.passkeys.remove": ACCOUNT,
  "Client.ts Client.passkeys.rename": ACCOUNT,
  "Client.ts Client.setEncryptedOnly": ACCOUNT,
  "classes/Bot.ts Bot.delete": BOT,
  "classes/Bot.ts Bot.edit": BOT,
  "classes/CalendarEvent.ts CalendarEvent.cancel": REMOVES,
  "classes/CalendarEvent.ts CalendarEvent.invite": NO_CONTENT,
  "classes/CalendarEvent.ts CalendarEvent.rsvp": NO_CONTENT,
  "classes/CalendarEvent.ts CalendarEvent.uninvite": REMOVES,
  "classes/Channel.ts Channel.#putReport": NO_CONTENT,
  "classes/Channel.ts Channel.#sendAck": NO_CONTENT,
  "classes/Channel.ts Channel.#watchRequest": CARRIER,
  "classes/Channel.ts Channel.addMember": NO_CONTENT,
  "classes/Channel.ts Channel.allowAnnotator": NO_CONTENT,
  "classes/Channel.ts Channel.announceRcCapable": NO_CONTENT,
  "classes/Channel.ts Channel.cancelScheduledMessage": REMOVES,
  "classes/Channel.ts Channel.createInvite": NO_CONTENT,
  "classes/Channel.ts Channel.declineCall": NO_CONTENT,
  "classes/Channel.ts Channel.delete": REMOVES,
  "classes/Channel.ts Channel.deleteMessages": REMOVES,
  "classes/Channel.ts Channel.edit": SETTINGS,
  "classes/Channel.ts Channel.endWatch": REMOVES,
  "classes/Channel.ts Channel.joinCall": NO_CONTENT,
  "classes/Channel.ts Channel.joinScreenLeg": NO_CONTENT,
  "classes/Channel.ts Channel.joinThread": NO_CONTENT,
  "classes/Channel.ts Channel.leaveThread": REMOVES,
  "classes/Channel.ts Channel.removeMember": REMOVES,
  "classes/Channel.ts Channel.requestControlTurn": NO_CONTENT,
  "classes/Channel.ts Channel.revokeAnnotators": REMOVES,
  "classes/Channel.ts Channel.setPermissions": SETTINGS,
  "classes/Channel.ts Channel.setWatching": NO_CONTENT,
  "classes/Channel.ts Channel.triggerSound": NO_CONTENT,
  "classes/Channel.ts Channel.unfollow": REMOVES,
  "classes/Channel.ts Channel.watchHost": NO_CONTENT,
  "classes/ChannelWebhook.ts ChannelWebhook.delete": REMOVES,
  "classes/ChannelWebhook.ts ChannelWebhook.edit": SETTINGS,
  "classes/DiscoverableServer.ts DiscoverableServer.join": NO_CONTENT,
  "classes/Emoji.ts Emoji.delete": REMOVES,
  "classes/Invite.ts ServerInvite.delete": REMOVES,
  "classes/MFA.ts MFA.createTicket": ACCOUNT,
  "classes/MFA.ts MFA.enableAuthenticator": ACCOUNT,
  "classes/MFA.ts MFATicket.deleteAccount": ACCOUNT,
  "classes/MFA.ts MFATicket.disableAccount": ACCOUNT,
  "classes/MFA.ts MFATicket.disableAuthenticator": ACCOUNT,
  "classes/MFA.ts MFATicket.fetchRecoveryCodes": ACCOUNT,
  "classes/MFA.ts MFATicket.generateAuthenticatorSecret": ACCOUNT,
  "classes/MFA.ts MFATicket.generateRecoveryCodes": ACCOUNT,
  "classes/Message.ts Message.clearReactions": REMOVES,
  "classes/Message.ts Message.delete": REMOVES,
  "classes/Message.ts Message.endPoll": NO_CONTENT,
  "classes/Message.ts Message.pin": NO_CONTENT,
  "classes/Message.ts Message.react": NO_CONTENT,
  "classes/Message.ts Message.removePollVote": REMOVES,
  "classes/Message.ts Message.retractSoftRes": REMOVES,
  "classes/Message.ts Message.unpin": REMOVES,
  "classes/Message.ts Message.unreact": REMOVES,
  "classes/PublicBot.ts PublicBot.addToGroup": NO_CONTENT,
  "classes/PublicBot.ts PublicBot.addToServer": NO_CONTENT,
  "classes/PublicInvite.ts ServerPublicInvite.join": NO_CONTENT,
  "classes/Server.ts Server.#protectedReq": CARRIER,
  "classes/Server.ts Server.ack": NO_CONTENT,
  "classes/Server.ts Server.banUser": REASON,
  "classes/Server.ts Server.createChannel": SETTINGS,
  "classes/Server.ts Server.createEmoji": SETTINGS,
  "classes/Server.ts Server.createProtectedChannel": SETTINGS,
  "classes/Server.ts Server.createRole": SETTINGS,
  "classes/Server.ts Server.delete": REMOVES,
  "classes/Server.ts Server.deleteEmoji": REMOVES,
  "classes/Server.ts Server.deleteRole": REMOVES,
  "classes/Server.ts Server.edit": SETTINGS,
  "classes/Server.ts Server.editRole": SETTINGS,
  "classes/Server.ts Server.kickUser": REASON,
  "classes/Server.ts Server.requestSeat": NO_CONTENT,
  "classes/Server.ts Server.reserveProtectedChannel": NO_CONTENT,
  "classes/Server.ts Server.setPermissions": SETTINGS,
  "classes/Server.ts Server.setProtectedGrant": NO_CONTENT,
  "classes/Server.ts Server.setRoleOrdering": SETTINGS,
  "classes/Server.ts Server.unbanUser": REMOVES,
  "classes/ServerBan.ts ServerBan.pardon": REMOVES,
  "classes/ServerMember.ts ServerMember.edit": SETTINGS,
  "classes/Session.ts Session.delete": ACCOUNT,
  "classes/Session.ts Session.rename": ACCOUNT,
  "classes/User.ts User.addFriend": ACCOUNT,
  "classes/User.ts User.blockUser": ACCOUNT,
  "classes/User.ts User.changeUsername": ACCOUNT,
  "classes/User.ts User.edit": ACCOUNT,
  "classes/User.ts User.giveRespect": ACCOUNT,
  "classes/User.ts User.removeFriend": ACCOUNT,
  "classes/User.ts User.removeRespect": ACCOUNT,
  "classes/User.ts User.unblockUser": ACCOUNT,
  "collections/AccountCollection.ts AccountCollection.#apiReq": CARRIER,
  "collections/AccountCollection.ts AccountCollection.addEmailFinish": ACCOUNT,
  "collections/AccountCollection.ts AccountCollection.addEmailStart": ACCOUNT,
  "collections/AccountCollection.ts AccountCollection.changeEmail": ACCOUNT,
  "collections/AccountCollection.ts AccountCollection.changePassword": ACCOUNT,
  "collections/AccountCollection.ts AccountCollection.confirmDelete": ACCOUNT,
  "collections/AccountCollection.ts AccountCollection.confirmPasswordReset":
    ACCOUNT,
  "collections/AccountCollection.ts AccountCollection.create": ACCOUNT,
  "collections/AccountCollection.ts AccountCollection.fetchSettings": ACCOUNT,
  "collections/AccountCollection.ts AccountCollection.resetPassword": ACCOUNT,
  "collections/AccountCollection.ts AccountCollection.reverify": ACCOUNT,
  "collections/AccountCollection.ts AccountCollection.setSettings": ACCOUNT,
  "collections/AccountCollection.ts AccountCollection.verify": ACCOUNT,
  "collections/AccountCollection.ts AccountCollection.webPushSubscribe":
    ACCOUNT,
  "collections/AccountCollection.ts AccountCollection.webPushUnsubscribe":
    ACCOUNT,
  "collections/BotCollection.ts BotCollection.createBot": BOT,
  "collections/ChannelCollection.ts ChannelCollection.apiReq": CARRIER,
  "collections/ChannelCollection.ts ChannelCollection.createGroup": SETTINGS,
  "collections/EventCollection.ts EventCollection.#send": CARRIER,
  "collections/EventCollection.ts EventCollection.apiReq": CARRIER,
  "collections/ServerCollection.ts ServerCollection.createServer": SETTINGS,
  "collections/SessionCollection.ts SessionCollection.deleteAll": ACCOUNT,
  "events/v1.ts handleEvent": ACCOUNT,
};

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const API_VERBS = new Set(["post", "put", "patch", "delete"]);

type Write = { at: number; line: number };
type Found = { key: string; writes: Write[]; guards: number[] };

/** What is called, without parentheses, casts and `!`. */
function calleeOf(call: ts.CallExpression): ts.Expression {
  let callee: ts.Expression = call.expression;
  while (
    ts.isParenthesizedExpression(callee) ||
    ts.isAsExpression(callee) ||
    ts.isNonNullExpression(callee)
  ) {
    callee = callee.expression;
  }
  return callee;
}

/** The last name of a call's callee, `#private` names included. */
function calleeName(call: ts.CallExpression): string | undefined {
  const callee = calleeOf(call);
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  if (ts.isIdentifier(callee)) return callee.text;
  return undefined;
}

/** Whether a call sends something to the server with a writing method. */
function isWrite(call: ts.CallExpression): boolean {
  const name = calleeName(call);
  const callee = calleeOf(call);

  // The generated client: `client.api.post(...)`
  if (
    name !== undefined &&
    API_VERBS.has(name) &&
    ts.isPropertyAccessExpression(callee) &&
    /(^|\.)api$/.test(callee.expression.getText())
  ) {
    return true;
  }

  // A plain `fetch`: any method but GET, a variable included
  if (name === "fetch" && ts.isIdentifier(callee)) {
    const init = call.arguments[1];
    if (init === undefined) return false;
    if (!ts.isObjectLiteralExpression(init)) return true;
    const method = init.properties.find(
      (entry) => entry.name?.getText() === "method",
    );
    if (method === undefined) return false;
    return !(
      ts.isPropertyAssignment(method) &&
      ts.isStringLiteral(method.initializer) &&
      method.initializer.text === "GET"
    );
  }

  // A helper that takes the method first: `apiReq("POST", ...)`
  const first = call.arguments[0];
  if (first === undefined) return false;
  if (ts.isStringLiteral(first)) return WRITE_METHODS.has(first.text);
  // ... or hands on the one it was given
  return (
    ts.isIdentifier(first) &&
    first.text === "method" &&
    name !== undefined &&
    /req|send/i.test(name)
  );
}

/** Every method and function of a source file, with its writes and checks. */
function scan(file: string, text: string): Found[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: Found[] = [];

  const visit = (node: ts.Node, owner: string, into: Found | undefined) => {
    let here = into;
    let name = owner;

    if (ts.isClassDeclaration(node) && node.name) {
      name = `${node.name.text}.`;
    } else if (
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessor(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isPropertyDeclaration(node) ||
      ts.isPropertyAssignment(node)
    ) {
      // An object of functions (`passkeys = { list, ... }`): each its own
      const holdsFunction =
        (ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)) &&
        !(node.initializer && ts.isArrowFunction(node.initializer));
      if (!into && node.name) {
        name = `${owner}${node.name.getText()}`;
        if (holdsFunction) name += ".";
        else {
          here = { key: `${file} ${name}`, writes: [], guards: [] };
          found.push(here);
        }
      }
    }

    if (ts.isCallExpression(node)) {
      const line = source.getLineAndCharacterOfPosition(node.getStart()).line;
      const target =
        here ??
        (() => {
          const loose = { key: `${file} (top)`, writes: [], guards: [] };
          found.push(loose);
          return loose as Found;
        })();
      if (isWrite(node)) {
        target.writes.push({ at: node.getStart(), line: line + 1 });
      }
      if (GUARDS.has(calleeName(node) ?? "")) {
        target.guards.push(node.getStart());
      }
    }

    ts.forEachChild(node, (child) => visit(child, name, here));
  };

  visit(source, "", undefined);
  return found.filter((entry) => entry.writes.length > 0);
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

const ROOT = fileURLToPath(SRC_ROOT);
const FOUND = sources(ROOT).flatMap((path) =>
  scan(relative(ROOT, path).split(sep).join("/"), readFileSync(path, "utf8")),
);
const BY_KEY = new Map(FOUND.map((entry) => [entry.key, entry]));

test("every write method is checked, or listed with its reason", () => {
  const unknown = FOUND.filter(
    ({ key }) => !GUARDED.includes(key) && !(key in UNGUARDED),
  ).map(({ key, writes }) => `${key} (line ${writes[0].line})`);
  assert.deepEqual(unknown, [], "write methods nobody decided about");
});

test("each content write is checked before every request it makes", () => {
  for (const key of GUARDED) {
    const entry = BY_KEY.get(key);
    assert.ok(entry, `${key} makes no request any more`);
    assert.ok(entry.guards.length > 0, `${key} has no check`);
    const first = Math.min(...entry.guards);
    for (const write of entry.writes) {
      assert.ok(first < write.at, `${key} asks after line ${write.line}`);
    }
  }
});

test("the list of unchecked methods names real ones", () => {
  for (const key of Object.keys(UNGUARDED)) {
    assert.ok(BY_KEY.has(key), `${key} makes no request any more`);
    assert.ok(UNGUARDED[key].length > 10, `${key} has no reason`);
    assert.ok(!GUARDED.includes(key), `${key} is on both lists`);
  }
});

test("the scan sees a write without a check, and one that asks too late", () => {
  const [bare, cast, late, ok] = scan(
    "x.ts",
    `class A {
      async bare() { return await fetch(url, { method: "POST" }); }
      async cast() { await (this.client.api.post as any)("/x", { body }); }
      async late() {
        await this.#c.apiReq("PUT", "/x", { body });
        this.#guardPlainWrite("send"); // this.#guardPlainWrite("send")
      }
      async ok() { this.#guardPlainWrite("send"); await this.client.api.post("/x"); }
      async reads() { await this.#c.apiReq("GET", "/x"); await fetch(url); }
    }`,
  );
  assert.deepEqual([bare.key, bare.guards.length], ["x.ts A.bare", 0]);
  assert.deepEqual([cast.key, cast.guards.length], ["x.ts A.cast", 0]);
  assert.equal(late.key, "x.ts A.late");
  assert.ok(late.guards[0] > late.writes[0].at);
  assert.ok(ok.guards[0] < ok.writes[0].at);
});
