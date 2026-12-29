import type { Setter } from "solid-js";
import { batch } from "solid-js";

import { ReactiveSet } from "@solid-primitives/set";
import type {
  Channel,
  ChannelUnread,
  Emoji,
  Error,
  FieldsChannel,
  FieldsMember,
  FieldsServer,
  FieldsUser,
  Member,
  MemberCompositeKey,
  Message,
  RelationshipStatus,
  Role,
  Server,
  User,
} from "stoat-api";

import type { Client, Events } from "../Client.js";
import type { EventData, EventRsvpData } from "../classes/CalendarEvent.js";
import type { ChannelFollowData } from "../classes/ChannelFollow.js";
import type { E2EEClientMessage, E2EEServerEvent } from "../classes/E2EE.js";
import type { InteractionCreateEvent } from "../classes/Interaction.js";
import { MessageEmbed } from "../classes/MessageEmbed.js";
import type { PollAnswerCountData } from "../classes/Poll.js";
import {
  softresStateFromWire,
  type SoftResData,
  type SoftResReserveData,
} from "../classes/SoftRes.js";
import type { ScheduledMessageData } from "../classes/ScheduledMessage.js";
import { ServerRole } from "../classes/ServerRole.js";
import type { ThreadChannelData } from "../classes/Thread.js";
import { VoiceParticipant } from "../classes/VoiceParticipant.js";
import { parseChannelProtectedHistory } from "../hydration/channel.js";
import { UNREAD_COUNT_CAP } from "../hydration/channelUnread.js";
import type { WatchSessionData } from "../lib/watch.js";
import { hydrate } from "../hydration/index.js";
import type { HydratedMessage } from "../hydration/message.js";
import { type GuestInfo, parseGuestInfo } from "../hydration/user.js";
import {
  PROTECTED_STRIPPED_FIELDS,
  carriesEncrypted,
  stripProtectedFlags,
} from "../lib/protected.js";
import type { ProtTankSummary } from "../types/prot.js";

import { redactEventForLog } from "./EventClient.js";

/**
 * Version 1 of the events protocol
 */
export type ProtocolV1 = {
  client: ClientMessage;
  server: ServerMessage;

  types: {
    policyChange: PolicyChange;
  };
};

/**
 * Messages sent to the server
 */
type ClientMessage =
  | { type: "Authenticate"; token: string }
  | {
      type: "BeginTyping";
      channel: string;
    }
  | {
      type: "EndTyping";
      channel: string;
    }
  | {
      type: "Ping";
      data: number;
    }
  | {
      type: "Pong";
      data: number;
    }
  | E2EEClientMessage;

/**
 * Messages sent from the server
 */
type ServerMessage =
  | { type: "Error"; data: Error }
  | { type: "Bulk"; v: ServerMessage[] }
  | { type: "Authenticated" }
  /**
   * This connection's session was deleted (revoked from another device,
   * "log out everywhere", or a bot token reset). Nothing more follows on it.
   */
  | { type: "Logout" }
  | ({ type: "Ready" } & Partial<ReadyData>)
  | { type: "Ping"; data: number }
  | { type: "Pong"; data: number }
  | ({ type: "Message" } & Message)
  | {
      type: "MessageUpdate";
      id: string;
      channel: string;
      data: Partial<Message>;
      /** Fields removed by this update (`FieldsMessage`). */
      clear?: ("Pinned" | "Components")[];
    }
  | {
      type: "MessageAppend";
      id: string;
      channel: string;
      append: Pick<Partial<Message>, "embeds">;
    }
  | { type: "MessageDelete"; id: string; channel: string }
  | {
      type: "MessageReact";
      id: string;
      channel_id: string;
      user_id: string;
      emoji_id: string;
    }
  | {
      type: "MessageUnreact";
      id: string;
      channel_id: string;
      user_id: string;
      emoji_id: string;
    }
  | {
      type: "MessageRemoveReaction";
      id: string;
      channel_id: string;
      emoji_id: string;
    }
  | { type: "BulkMessageDelete"; channel: string; ids: string[] }
  | ({ type: "ChannelCreate" } & (Channel | ThreadChannelData))
  | {
      type: "ChannelUpdate";
      id: string;
      data: Partial<Channel>;
      clear?: FieldsChannel[];
    }
  | { type: "ChannelDelete"; id: string }
  | { type: "ChannelGroupJoin"; id: string; user: string }
  | { type: "ChannelGroupLeave"; id: string; user: string }
  | { type: "ChannelStartTyping"; id: string; user: string }
  | { type: "ChannelStopTyping"; id: string; user: string }
  | { type: "ChannelAck"; id: string; user: string; message_id: string }
  | { type: "ThreadMemberJoin"; id: string; user: string }
  | { type: "ThreadMemberLeave"; id: string; user: string }
  | {
      type: "ServerCreate";
      id: string;
      server: Server;
      channels: Channel[];
    }
  | {
      type: "ServerUpdate";
      id: string;
      data: Partial<Server>;
      clear?: FieldsServer[];
    }
  | { type: "ServerDelete"; id: string }
  | {
      type: "ServerMemberUpdate";
      id: MemberCompositeKey;
      data: Partial<Member>;
      clear?: FieldsMember[];
    }
  | { type: "ServerMemberJoin"; id: string; user: string }
  | { type: "ServerMemberLeave"; id: string; user: string }
  | {
      type: "ServerRoleUpdate";
      id: string;
      role_id: string;
      data: Partial<Role>;
    }
  | { type: "ServerRoleDelete"; id: string; role_id: string }
  | {
      type: "UserUpdate";
      id: string;
      data: Partial<User>;
      clear?: FieldsUser[];
    }
  | { type: "UserRelationship"; user: User; status: RelationshipStatus }
  | { type: "UserPresence"; id: string; online: boolean }
  | {
      type: "UserSettingsUpdate";
      id: string;
      update: { [key: string]: [number, string] };
    }
  | { type: "UserPlatformWipe"; user_id: string; flags: number }
  | ({ type: "EmojiCreate" } & Emoji)
  | { type: "EmojiDelete"; id: string }
  | ({
      type: "Auth";
    } & (
      | {
          event_type: "DeleteSession";
          user_id: string;
          session_id: string;
        }
      | {
          event_type: "DeleteAllSessions";
          user_id: string;
          exclude_session_id: string;
        }
    ))
  | {
      type: "VoiceChannelJoin";
      id: string;
      state: UserVoiceState;
    }
  | {
      type: "VoiceChannelLeave";
      id: string;
      user: string;
    }
  | {
      type: "VoiceChannelMove";
      user: string;
      from: string;
      to: string;
      state: UserVoiceState;
    }
  | {
      type: "UserVoiceStateUpdate";
      id: string;
      channel_id: string;
      data: Partial<UserVoiceState>;
    }
  | {
      /**
       * The server moved this user to another voice channel. Every sender
       * goes through the backend's one emitter,
       * `move_user_to_voice_channel_expecting` (core database
       * `voice/mod.rs`), which is reached from two places: the member edit
       * route (`member_edit.rs`: a moderator's move, or the user moving
       * themselves from the session that owns their call) and the AFK idle
       * sweep in crond (`afk_sweep.rs`), which has no acting user. Nothing on
       * the wire says which one it was.
       *
       * Delivered to ONE SESSION: the one recorded as owning the user's
       * participant in `from`, never to every session of the user. The
       * server sends this BEFORE it evicts the source connection from the
       * old room, so a client that ignores it is left in no call at all.
       *
       * Every optional field below is ABSENT (not `null`) when the server
       * does not send it. Re-emitted as `voiceMoveRequested` (see
       * `VoiceMoveRequest` in `Client.ts` for what each field means to the
       * receiving session).
       */
      type: "UserMoveVoiceChannel";
      /**
       * The node NAME (a key into the server's livekit config). Not
       * connectable; kept for parity with the wire event. Dial `url`.
       */
      node: string;
      /**
       * Public LiveKit URL of the destination node. Absent when the node has
       * no public URL configured.
       */
      url?: string;
      /**
       * Device suffix of the identity `token` was minted for, sent only when
       * the moved connection is proven the receiving session's. Addressing
       * only: absent means "not named", never "any device".
       */
      device_id?: string;
      /**
       * The SOURCE connection's per-connection nonce: the LiveKit token
       * attribute `"conn"` of the connection being moved, never the new
       * token's. Present only when the SFU reported one and the moved
       * connection is proven the receiving session's.
       */
      conn_nonce?: string;
      from: string;
      to: string;
      /**
       * The destination token, present only when the server minted one for
       * the receiving session's recorded seat kind. A live SFU credential:
       * never log it (the debug log goes through `redactEventForLog`).
       */
      token?: string;
    }
  | {
      /**
       * A sharer offered remote control of their machine to this user.
       * PRIVATE topic — the target only. Ships dark behind the server's
       * `remote_control` feature flag.
       *
       * The two byte fields are opaque base64 carried for the slice-3 key
       * agreement; nothing in this library interprets them.
       */
      type: "RemoteControlOffered";
      channel_id: string;
      offer_id: string;
      sharer_id: string;
      target_id: string;
      sharer_ephemeral_pub: string;
      rc_session_id: string;
    }
  | {
      /** A control offer was declined. PRIVATE topic — the sharer only. */
      type: "RemoteControlDeclined";
      channel_id: string;
      offer_id: string;
      sharer_id: string;
      target_id: string;
    }
  | {
      /**
       * A control offer was accepted and the grant is live. PRIVATE topic —
       * the SHARER only: this is the return path of the key exchange and
       * carries the controller's ephemeral public key.
       */
      type: "RemoteControlAccepted";
      channel_id: string;
      offer_id: string;
      grant_id: string;
      sharer_id: string;
      controller_id: string;
      controller_ephemeral_pub: string;
    }
  | {
      /**
       * Redacted channel-topic visibility event: a control session is
       * active in this channel, and between whom. Carries no grant id and
       * nothing actionable. Keyed by (channel_id, sharer_id).
       */
      type: "RemoteControlActive";
      channel_id: string;
      sharer_id: string;
      controller_id: string;
    }
  | {
      /**
       * A control session ended. Channel topic, keyed like
       * `RemoteControlActive` so the indicator clears on (channel_id,
       * sharer_id).
       */
      type: "RemoteControlEnded";
      channel_id: string;
      sharer_id: string;
      reason: string;
    }
  | {
      /**
       * A call participant asked a streaming participant for a control turn
       * ("ask for a turn"). Addressed privately to the SHARER only, and like
       * every private event it reaches all of the sharer's sessions —
       * receivers must scope to the call they are actually in.
       *
       * `requester_id` is stamped by the server from the authenticated
       * caller. The event is a SUGGESTION for the sharer's queue UI: it
       * grants nothing, and every actual turn still runs the full
       * offer→accept→arm path with its native dialog.
       */
      type: "CallControlRequest";
      channel_id: string;
      requester_id: string;
      sharer_id: string;
    }
  | {
      type: "UserSlowmodes";
      slowmodes: UserSlowmodes[];
    }
  | {
      type: "ReportCreate";
      _id: string;
      author_id: string;
      content: {
        type: "Message" | "Server" | "User";
        id: string;
        report_reason: string;
      };
      additional_context: string;
      status: string;
    }
  | {
      /**
       * Something about a Protected server's seats, channels or grant
       * changed; says only which server.
       */
      type: "ServerProtectionChanged";
      server_id: string;
    }
  | { type: "CalendarEventCreate"; event: EventData }
  | { type: "CalendarEventUpdate"; event: EventData }
  | { type: "CalendarEventInvite"; event: EventData }
  | { type: "CalendarEventRsvp"; rsvp: EventRsvpData }
  | { type: "InteractionCreate"; interaction: InteractionCreateEvent }
  | { type: "InteractionEphemeralMessage"; message: Message }
  | {
      type: "PollVoteUpdate";
      id: string;
      channel_id: string;
      message_id: string;
      counts: PollAnswerCountData[];
      total_votes: number;
    }
  | {
      type: "PollClose";
      id: string;
      channel_id: string;
      message_id: string;
      counts: PollAnswerCountData[];
      total_votes: number;
    }
  | {
      type: "SoftresReserveUpdate";
      id: string;
      channel_id: string;
      message_id: string;
      total_reserves: number;
      /**
       * New counts for the CHANGED items only (a delta, not the full
       * map); an item retracted to zero arrives as an explicit 0. Absent
       * on hidden sheets.
       */
      changed_item_counts?: Record<string, number>;
      /** The set/replaced row. Absent on hidden sheets and on retract. */
      reserve?: SoftResReserveData;
      /** The retracting user's id. Absent on hidden sheets and on set. */
      removed_user?: string;
    }
  | {
      type: "SoftresSheetUpdate";
      id: string;
      channel_id: string;
      message_id: string;
      /**
       * The PUBLIC-gated model (no viewer: `my_reserve` never populated;
       * reserves / item_counts absent when hidden, even for the leader,
       * who refetches over REST).
       */
      sheet: SoftResData;
    }
  | {
      type: "SoundboardSound";
      id: string;
      channel_id: string;
      server_id: string;
      emoji?: string;
    }
  | {
      type: "CallCaption";
      channel_id: string;
      /**
       * Speaker's SFU identity (device-qualified on E2EE-capable calls).
       * Resolved server-side — this is what participant tiles are keyed by,
       * so it is deliberately not something a sender can choose.
       */
      identity: string;
      user_id: string;
      text: string;
      lang: string;
    }
  | {
      type: "CallAnnotation";
      channel_id: string;
      /**
       * Annotator's SFU identity, resolved server-side. The server ASSERTS
       * attribution — it stops a CLIENT drawing in someone else's name, but
       * is not something the transport can prove end-to-end; UI copy must
       * present it as "who the server says is drawing".
       */
      annotator_identity: string;
      annotator_id: string;
      /** The screen-sharer whose surface is drawn on (server-validated). */
      target_identity: string;
      target_id: string;
      /**
       * Polylines normalized to the shared surface's content box: flattened
       * x,y pairs as FIXED-POINT integers 0..=10000 over the unit square
       * (divide by 10000), with palette + width CLASS indexes (raw colors
       * never cross the wire).
       */
      strokes: { points: number[]; color: number; width: number }[];
      seq: number;
    }
  | {
      type: "CallAnnotationConsent";
      channel_id: string;
      sharer_id: string;
      /**
       * The sharer's COMPLETE new draw allowlist. Empty means revoked:
       * drop that sharer's rendered strokes immediately and hide the draw
       * affordance — the one-action revoke is the phishing backstop, not
       * the fade.
       */
      allowed: string[];
    }
  | {
      /**
       * A voice channel's watch-together session was created or changed —
       * the COMPLETE session every time (private topic, call members only).
       * Apply iff `session.seq` is greater than the last applied for the
       * same `session.id`.
       */
      type: "WatchSessionUpdate";
      channel_id: string;
      session: WatchSessionData;
    }
  | {
      /** The watch-together session ended (host stopped/left, call ended,
       * moderator). Tear the player down regardless of `id`. */
      type: "WatchSessionEnd";
      channel_id: string;
      id: string;
    }
  | { type: "MessageScheduled"; message: ScheduledMessageData }
  | { type: "MessageScheduleCancelled"; id: string; channel: string }
  | {
      type: "ScheduledMessageFailed";
      id: string;
      channel: string;
      reason: string;
    }
  | { type: "ChannelFollowCreate"; follow: ChannelFollowData }
  | {
      type: "ChannelFollowDelete";
      id: string;
      source_channel: string;
      target_channel: string;
    }
  | { type: "ChannelFollowersUpdate"; channel: string }
  | {
      type: "DiscordImportProgress";
      job_id: string;
      /** Opaque server stage string — later slices add values */
      stage: string;
      done: number;
      /** May legitimately be 0 while the stage is indeterminate */
      total: number;
    }
  | {
      type: "DiscordImportComplete";
      job_id: string;
      server_id: string;
      invite_code: string;
    }
  | { type: "DiscordImportFailed"; job_id: string; error: string }
  | { type: "ProtBalanceUpdate"; balance: number; version: number }
  | { type: "ProtTankUpdate"; channel: string; tank?: ProtTankSummary }
  | {
      /**
       * A user declined a ringing call. Sent privately to the user who
       * declined, so their other sessions stop ringing. In a direct message
       * it is also sent to the channel, so the caller can show the decline.
       */
      type: "VoiceCallDeclined";
      channel_id: string;
      call_id: string;
      user_id: string;
    }
  | {
      /**
       * Message status in a 1:1 direct message (private topic). `user` is
       * whose pointers these are: always the other person. Sent when one of
       * their pointers moved while status is on (both pointers, as stored),
       * and with no pointers when a settings change turned status on or off
       * between the two.
       */
      type: "ChannelStatus";
      channel: string;
      user: string;
      enabled: boolean;
      delivered_to?: string;
      opened_to?: string;
    }
  | E2EEServerEvent;

/**
 * Policy change type
 */
type PolicyChange = {
  created_time: string;
  effective_time: string;
  description: string;
  url: string;
};

/**
 * Voice state for a user
 */
export type UserVoiceState = {
  id: string;
  joined_at: number;
  is_receiving: boolean;
  is_publishing: boolean;
  /**
   * True while EITHER a screen-video or screen-audio track is live — the two
   * are conflated, so this can read true with no video published at all.
   * Anything that needs "screen video is actually live" must use
   * `screen_video` instead.
   */
  screensharing: boolean;
  camera: boolean;
  /**
   * True only while a screen VIDEO track is live. Additive field — absent
   * from payloads sent by older servers, so treat missing as false.
   */
  screen_video?: boolean;
  /**
   * True while this participant has told the server they are recording the
   * call locally. Additive field — treat missing as false.
   *
   * A SELF-REPORT, unlike every other flag here: the recording runs in the
   * participant's own client and neither the SFU nor the API can observe it,
   * so false means "nobody said they are recording", not "nobody is". It
   * rides on voice state precisely so a late joiner sees an in-progress
   * recording in the roster they read on join.
   */
  recording?: boolean;
  /**
   * True while this participant's client has told the server it can RECEIVE
   * remote control (a desktop build with a working native layer). Additive
   * field — treat missing as false.
   *
   * A SELF-REPORT like `recording`, with one extra reading rule: false also
   * covers "hasn't said" — clients that predate the announce route are
   * capable but silent — so absence must render as unknown, never as
   * "cannot take control". Advisory routing for the pass-the-controller
   * queue; the server neither verifies nor acts on it.
   */
  rc_capable?: boolean;
  /**
   * True while this participant has the channel's watch-together session
   * attached. Additive field — treat missing as false.
   *
   * A SELF-REPORT like `recording`: the player runs in the participant's
   * client. A bare roster boolean — WHAT is being watched stays on the
   * private watch fan-out; this only says "in a watch party", which is what
   * lets the channel list hint at one without joining the call. The server
   * refuses the claim while the channel has no session and clears it for
   * every member when the session ends.
   */
  watching?: boolean;
};

/**
 * Voice state for a channel
 */
type ChannelVoiceState = {
  id: string;
  participants: UserVoiceState[];
};

/**
 * Channel slowmodes for the active user
 */
export type UserSlowmodes = {
  channel_id: string;
  duration: number;
  retry_after: number;
  receivedAt?: number;
};

/**
 * Initial synchronisation packet
 */
type ReadyData = {
  users: User[];
  servers: Server[];
  channels: (Channel | ThreadChannelData)[];
  members: Member[];
  emojis: Emoji[];
  voice_states: ChannelVoiceState[];

  user_settings: Record<string, unknown>;
  channel_unreads: ChannelUnread[];

  policy_changes: PolicyChange[];
};

/**
 * Whether a message event targets a row the E2EE layer authenticated. Its id
 * is the server's envelope id, so the server can forge edits, deletes and
 * reactions aimed at it; those must never touch a row shown under the lock.
 * @param client Client
 * @param id Message id
 * @returns Whether the row is end-to-end encrypted
 */
function isEncryptedRow(client: Client, id: string): boolean {
  return client.e2ee?.isEncryptedMessage(id) === true;
}

/**
 * Whether a server message event targets a Protected-channel row (plan D2):
 * its channel is protected or pinned or in a Protected server, the event
 * data carries `encrypted`, or the cached row does. Such rows take only pin
 * changes from the server.
 * Unlike `isEncryptedRow`, delete, reactions and acks still apply.
 * @param client Client
 * @param channelId Channel id from the event
 * @param id Message id
 * @param data Event data, if any
 */
function isProtectedRowEvent(
  client: Client,
  channelId: string,
  id: string,
  data?: object,
): boolean {
  return (
    client.stripsPlainRows(channelId) ||
    (data !== undefined && carriesEncrypted(data)) ||
    (client.messages.has(id) &&
      client.messages.getUnderlyingObject(id).encrypted !== undefined)
  );
}

/**
 * The channel a message event that changes an existing row applies to: the
 * channel the cached row is stored under, never the one the event names. An
 * event that names another channel than the cached row is refused
 * (`undefined`): a server must not be able to pick the rules a row is
 * updated by, or move it, by naming a channel of its choice. With no cached
 * row, or a partial that has no channel yet, the event's channel is all
 * there is. Logs ids only.
 * @param client Client
 * @param id Message id
 * @param eventChannel Channel id from the event
 */
function eventRowChannel(
  client: Client,
  id: string,
  eventChannel: string,
): string | undefined {
  if (!client.messages.has(id)) return eventChannel;

  const cached = client.messages.getUnderlyingObject(id).channelId as
    | string
    | undefined;
  if (cached === undefined) return eventChannel;

  if (cached !== eventChannel) {
    console.warn("[messages] dropped an event that names another channel", {
      channelId: cached,
      messageId: id,
    });
    return undefined;
  }

  return cached;
}

/**
 * Take the server-controlled fields off a LIVE plaintext row of a protected
 * or pinned channel before it is hydrated (S4, R-W4-17). Hydration would
 * strip them as well, with two exceptions this closes: it keeps the fields
 * of a row the channel's verified reveal covers, and it stashes what it
 * strips for a later reveal. A message that is genuinely new cannot carry
 * an id at or below the boundary, so a live row is never one the reveal is
 * about: only a fetch stores a revealed row. Rows that carry `encrypted`
 * are left to hydration, which strips them and never stashes.
 *
 * The response to a send (message, poll, sheet, forward, forum post) is a
 * live row as well and goes through here before it is stored (R-W4-38);
 * see `Client.stripLiveProtectedRow`.
 * @param client Client
 * @param message Wire message from a live event; changed in place
 */
export function stripLiveProtectedRow(client: Client, message: Message): void {
  if (!client.stripsPlainRows(message.channel)) return;
  if (carriesEncrypted(message)) return;

  const wire = message as unknown as Record<string, unknown>;
  for (const field of PROTECTED_STRIPPED_FIELDS) delete wire[field];

  if (typeof wire.flags === "number") {
    wire.flags = stripProtectedFlags(wire.flags);
  } else if (wire.flags != null) {
    delete wire.flags;
  }
}

/**
 * Apply a channel object's or partial's `protected_history` (S4, design 9.5
 * "Wipe purge"). Absent or malformed changes nothing. Otherwise the value
 * lands on a cached server text channel, and with the wipe `requested` or
 * `done` the cached plaintext rows of the channel at or below the boundary
 * are removed, the channel is marked wiped for the session and the removed
 * rows are announced as `messageDeleteBulk` so open lists drop them.
 * Encrypted rows are never touched. Ignored for a cached channel of
 * another type.
 *
 * Server input: it can only remove cached text and stop a reveal, never
 * reveal a row.
 * @param client Client
 * @param channelId Channel id
 * @param raw Wire `protected_history`, if any
 */
function applyProtectedHistory(
  client: Client,
  channelId: string,
  raw: unknown,
): void {
  if (raw === undefined) return;

  const cached = client.channels.has(channelId)
    ? client.channels.getUnderlyingObject(channelId)
    : undefined;
  if (
    cached &&
    cached.channelType !== undefined &&
    cached.channelType !== "TextChannel"
  ) {
    return;
  }

  const history = parseChannelProtectedHistory(raw);
  if (!history) return;

  batch(() => {
    if (cached) {
      client.channels.updateUnderlyingObject(
        channelId,
        "protectedHistory",
        history,
      );
    }

    if (history.wipe.state === "none") return;

    // The purge answers ids; the event carries the rows as they were
    const rows = new Map<string, HydratedMessage>();
    for (const id of client.messages.keys()) {
      const row = client.messages.getUnderlyingObject(id);
      if (row.channelId === channelId) rows.set(id, row);
    }

    const removed = client.purgePreProtectRows(channelId, history.boundary);
    if (removed.length) {
      client.emit(
        "messageDeleteBulk",
        removed.map((id) => rows.get(id)!).filter((row) => row),
        client.channels.get(channelId),
      );
    }
  });
}

/**
 * Whether two guest states are the same: both not a guest, or both a guest
 * with the same expiry time and the same server.
 * @param a One guest state
 * @param b The other
 */
function sameGuestInfo(
  a: GuestInfo | undefined,
  b: GuestInfo | undefined,
): boolean {
  if (!a || !b) return !a && !b;

  return (
    a.expiresAt?.getTime() === b.expiresAt?.getTime() &&
    a.serverId === b.serverId
  );
}

/**
 * Handle an event for the Client
 * @param client Client
 * @param event Event
 * @param setReady Signal state change
 */
export async function handleEvent(
  client: Client,
  event: ServerMessage,
  setReady: Setter<boolean>,
): Promise<void> {
  if (client.options.debug) {
    console.debug("[S->C]", redactEventForLog(event));
  }

  switch (event.type) {
    case "Bulk": {
      for (const item of event.v) {
        handleEvent(client, item, setReady);
      }
      break;
    }
    case "Ready": {
      // Load the protected pins before any channel is applied, so the
      // one-way flag and the D25 strip see them (plan D9a). Pins stored
      // under any account on this device count; the user's own list is
      // loaded on top for writes
      client.protectedPins.loadDevice();
      const selfId =
        event.users?.find((user) => user.relationship === "User")?._id ??
        client.user?.id;
      if (selfId) client.protectedPins.loadFor(selfId);
      // The Protected servers, the same way. A Ready that names another
      // account than before drops nothing from either list
      client.protectedServers.loadDevice();
      if (selfId) client.protectedServers.loadFor(selfId);

      batch(() => {
        if (event.users) {
          for (const user of event.users) {
            const known =
              client.users.has(user._id) && !client.users.isPartial(user._id);
            const u = client.users.getOrCreate(user._id, user);

            // A known user is kept as cached, so a setting changed while
            // the socket was down would stay stale. Refresh this one field
            // from the full object; an absent key means false.
            if (known) {
              const only =
                (user as { e2ee_only?: unknown }).e2ee_only === true;
              if (u.e2eeOnly !== only) {
                client.users.updateUnderlyingObject(
                  user._id,
                  "e2eeOnly",
                  only,
                );
              }

              // The session user's own privacy settings, the same way; an
              // absent setting means on
              if (user.relationship === "User") {
                const status =
                  (user as { privacy?: { message_status?: unknown } | null })
                    .privacy?.message_status !== false;
                if (u.messageStatusSetting !== status) {
                  client.users.updateUnderlyingObject(
                    user._id,
                    "messageStatusSetting",
                    status,
                  );
                }
              }

              // Guest status is refreshed the same way. When a guest turns
              // into a full account, the upgrade reaches this session as a
              // reconnect, so the Ready object is the source of truth for
              // the guest flag. An absent key means not a guest. Written
              // only on a change, so a plain reconnect wakes no reader, and
              // as a whole object, so old details are replaced, not merged.
              const guest = parseGuestInfo((user as { guest?: unknown }).guest);
              if (
                !sameGuestInfo(
                  client.users.getUnderlyingObject(user._id).guestInfo,
                  guest,
                )
              ) {
                client.users.updateUnderlyingObject(user._id, {
                  guestInfo: guest,
                });
              }
            }

            if (u.relationship === "User") {
              client.user = u;
            }
          }
        }

        if (event.servers) {
          for (const server of event.servers) {
            const known =
              client.servers.has(server._id) &&
              !client.servers.isPartial(server._id);
            client.servers.getOrCreate(server._id, server);

            // A known server is kept as cached too, so a guest setting
            // changed while the socket was down would stay stale. Refresh
            // the two guest fields from the full object: an absent
            // `allow_guests` means off, an absent `guest_voice_channel`
            // means none. Written only on a change.
            if (known) {
              const wire = server as {
                allow_guests?: unknown;
                guest_voice_channel?: unknown;
              };
              const cached = client.servers.getUnderlyingObject(server._id);

              // A channel made in a Protected server meanwhile must not
              // look like one the server hides, so its list is taken too
              // (getOrCreate has noted it, for every server)
              if (
                client.protectedServers.has(server._id) &&
                Array.isArray(server.channels) &&
                (server.channels.length !== cached.channelIds.size ||
                  server.channels.some((id) => !cached.channelIds.has(id)))
              ) {
                client.servers.updateUnderlyingObject(
                  server._id,
                  "channelIds",
                  new ReactiveSet(server.channels),
                );
              }

              const allowGuests = wire.allow_guests === true;
              if (cached.allowGuests !== allowGuests) {
                client.servers.updateUnderlyingObject(
                  server._id,
                  "allowGuests",
                  allowGuests,
                );
              }

              const guestVoiceChannelId =
                typeof wire.guest_voice_channel === "string"
                  ? wire.guest_voice_channel
                  : undefined;
              if (cached.guestVoiceChannelId !== guestVoiceChannelId) {
                client.servers.updateUnderlyingObject(
                  server._id,
                  "guestVoiceChannelId",
                  guestVoiceChannelId,
                );
              }
            }
          }
        }

        if (event.members) {
          for (const member of event.members) {
            client.serverMembers.getOrCreate(member._id, member);
          }
        }

        if (event.channels) {
          for (const channel of event.channels) {
            const instance = client.channels.getOrCreate(channel._id, channel);
            // One-way: `true` lands on an already-cached channel too; a
            // pinned channel without it is reported as stripped (plan D1)
            client.applyProtectedFlag(
              channel._id,
              (channel as { protected?: unknown }).protected,
              true,
            );
            // One-way: `true` lands on an already-cached group too
            client.applyE2eeOnlyFlag(
              channel._id,
              (channel as { e2ee_only?: unknown }).e2ee_only,
            );
            // Lands on an already-cached channel too: a wipe that happened
            // while the socket was down purges what is still cached (S4)
            applyProtectedHistory(
              client,
              channel._id,
              (channel as { protected_history?: unknown }).protected_history,
            );
            // Ready only ever includes threads the user has JOINED, so seed
            // self-membership — the wire shape carries no membership list.
            if (instance.isThread && client.user) {
              instance.threadMembers.add(client.user.id);
            }
          }
        }

        // A channel deleted or closed to this user while the socket was down
        // would otherwise stay held, and never be up to date again
        client.dropMissingChannels(event.servers, event.channels);

        if (event.voice_states) {
          for (const state of event.voice_states) {
            const channel = client.channels.get(state.id);
            if (channel) {
              channel.voiceParticipants.clear();

              for (const participant of state.participants) {
                channel.voiceParticipants.set(
                  participant.id,
                  new VoiceParticipant(client, participant),
                );
              }
            }
          }
        }
        if (event.emojis) {
          for (const emoji of event.emojis) {
            client.emojis.getOrCreate(emoji._id, emoji);
          }
        }
      });

      // Message status: keep the server's last message ids from this Ready
      // and mark stored statuses stale (see Client.noteReadyChannels)
      client.noteReadyChannels(event.channels ?? []);

      if (client.options.syncUnreads) {
        await client.channelUnreads.sync();

        // Message status: what arrived while this client was away was
        // delivered now (muted direct messages too: the read pointers
        // decide). The E2EE adapter calls this again once it is ready
        client.reportUnreadDelivered();
      }

      setReady(true);
      client.emit("ready");

      if (event.policy_changes?.length) {
        client.emit("policyChanges", event.policy_changes, async () =>
          client.api.post("/policy/acknowledge"),
        );
      }

      break;
    }
    case "Message": {
      // Genuine encrypted messages never arrive as Message events; the E2EE
      // layer creates them locally. A Message event carrying a trusted id must
      // never create or replace a row shown as decrypted, so it is dropped
      // before any hydration, unread count or emit.
      if (isEncryptedRow(client, event._id)) break;
      // An id cached under another channel is not a row of the channel this
      // event names: that channel's last message does not move and the
      // cached row is not handed to the adapter as one of its own
      if (eventRowChannel(client, event._id, event.channel) === undefined) {
        break;
      }
      // A row that isn't encrypted is not taken in a Protected server: not
      // stored, not counted as unread and not announced
      if (client.refusesPlainRow(event)) break;
      // A live plaintext row of a protected channel is never revealed and
      // never stashed, whatever its id says (S4, R-W4-17)
      stripLiveProtectedRow(client, event);
      // A protected row is stored without server text (hydration strips
      // it); its server mentions and attachments never touch unread state
      const protectedRow = isProtectedRowEvent(
        client,
        event.channel,
        event._id,
        event,
      );
      batch(() => {
        const channel = client.channels.get(event.channel);

        if (!client.messages.has(event._id)) {
          if (event.member) {
            client.serverMembers.getOrCreate(event.member._id, event.member);
          }

          if (event.user) {
            client.users.getOrCreate(event.user._id, event.user);
          }

          delete event.member;
          delete event.user;

          client.messages.getOrCreate(event._id, event, true);

          // A delivered scheduled message arrives as a normal Message
          // whose nonce is the pending row's id (stamped by the delivery
          // daemon) — reconcile the author's pending queue so the bar
          // never offers a cancel for something already sent.
          if (event.nonce && client.scheduledMessages.has(event.nonce)) {
            client.scheduledMessages.delete(event.nonce);
          }

          // Own messages never count: the server acks the channel for the
          // author at send time, and the server's ChannelAck that follows a
          // live send clears it on every session. No local ack here.
          if (
            channel &&
            client.options.syncUnreads &&
            event.author !== client.user?.id
          ) {
            const unread = client.channelUnreads.for(channel);

            // Only a message past the read pointer counts, so a ChannelAck
            // that raced ahead of its Message leaves nothing to count.
            if ((unread.lastMessageId ?? "0").localeCompare(event._id) === -1) {
              // Keep the badge count live between connects. It saturates at
              // the same cap the server uses, so the two agree on "99+".
              client.channelUnreads.updateUnderlyingObject(
                channel.id,
                "unreadCount",
                Math.min(unread.unreadCount + 1, UNREAD_COUNT_CAP),
              );

              if (
                !protectedRow &&
                event.attachments?.length &&
                !unread.unreadHasAttachments
              ) {
                client.channelUnreads.updateUnderlyingObject(
                  channel.id,
                  "unreadHasAttachments",
                  true,
                );
              }

              if (!protectedRow && event.mentions?.includes(client.user!.id)) {
                unread.messageMentionIds.add(event._id);
              }
            }
          }
        }

        // Outside the dedupe: the sender's HTTP response may have cached the
        // message first. Forward-only, so a late or replayed event never
        // moves the channel's last message back.
        if (
          channel &&
          (channel.lastMessageId ?? "0").localeCompare(event._id) === -1
        ) {
          client.channels.updateUnderlyingObject(
            channel.id,
            "lastMessageId",
            event._id,
          );
        }
      });

      // Message status: the other person's message reached this device.
      // `noteDelivered` sends nothing outside a plain 1:1 direct message of
      // this user, or while the feature or the setting is off
      if (!protectedRow && event.author !== client.user?.id) {
        client.channels.get(event.channel)?.noteDelivered(event._id);
      }

      // Hand the stored (stripped) protected row to the adapter to decrypt
      if (protectedRow) {
        const message = client.messages.get(event._id);
        if (message) {
          try {
            client.e2ee?.onProtectedMessage?.(message);
          } catch {
            console.error("[protected] onProtectedMessage failed", {
              messageId: event._id,
            });
          }
        }
      }
      break;
    }
    case "MessageUpdate": {
      if (isEncryptedRow(client, event.id)) break;
      // Decided by the channel the row is cached under, not the event's
      const channelId = eventRowChannel(client, event.id, event.channel);
      if (channelId === undefined) break;
      if (isProtectedRowEvent(client, channelId, event.id, event.data)) {
        // Protected row (plan D2): only the pin state is server-controlled.
        // No edit stamp, no content, no other field.
        const message = client.messages.getOrPartial(event.id);
        if (!message) break;

        let pinned: boolean | undefined;
        if (typeof event.data.pinned === "boolean") pinned = event.data.pinned;
        if (event.clear?.includes("Pinned")) pinned = false;
        if (pinned === undefined) break;

        const previousMessage = {
          ...client.messages.getUnderlyingObject(event.id),
          channelId,
        };
        client.messages.updateUnderlyingObject(event.id, "pinned", pinned);
        client.emit("messageUpdate", message, previousMessage);
        break;
      }
      const message = client.messages.getOrPartial(event.id);
      if (message) {
        const previousMessage = {
          ...client.messages.getUnderlyingObject(event.id),
          channelId,
        };

        // `channel` last: the update data never moves the row
        const { editedAt, ephemeralExpiresAt, ...fields } = hydrate(
          "message",
          { ...event.data, channel: channelId },
          client,
          false,
        );
        // A row's blob ids are set when it is stored; no update changes them
        delete (fields as Partial<typeof fields>).blobIds;

        client.messages.updateUnderlyingObject(event.id, {
          ...fields,
          // The deletion time is set at send and never withdrawn: only an
          // update whose `ephemeral.expires_at` parses sets or moves it. A
          // missing, null or malformed one leaves it as it was
          ...(ephemeralExpiresAt !== undefined && { ephemeralExpiresAt }),
          // Only an edit carries `edited`. A pin, cleared reactions or the
          // attachments left after some were removed are not edits
          ...(event.data.edited != null && {
            // The server's time, or now when it does not parse
            editedAt:
              editedAt && !Number.isNaN(editedAt.getTime())
                ? editedAt
                : new Date(),
          }),
        });

        // Apply cleared fields (e.g. a component edit-response retiring
        // its rows sends clear: ["Components"])
        for (const field of event.clear ?? []) {
          if (field === "Components") {
            client.messages.updateUnderlyingObject(
              event.id,
              "components",
              undefined,
            );
          } else if (field === "Pinned") {
            client.messages.updateUnderlyingObject(event.id, "pinned", false);
          }
        }

        client.emit("messageUpdate", message, previousMessage);
      }
      break;
    }
    case "MessageAppend": {
      if (isEncryptedRow(client, event.id)) break;
      // Decided by the channel the row is cached under, not the event's
      const channelId = eventRowChannel(client, event.id, event.channel);
      if (channelId === undefined) break;
      // Server embeds never land on a protected row (plan D2)
      if (isProtectedRowEvent(client, channelId, event.id)) break;
      const message = client.messages.getOrPartial(event.id);
      if (message) {
        const previousMessage = {
          ...client.messages.getUnderlyingObject(event.id),
          channelId,
        };

        client.messages.updateUnderlyingObject(event.id, "embeds", (embeds) => [
          ...(embeds ?? []),
          ...(event.append.embeds?.map((embed) =>
            MessageEmbed.from(client, embed),
          ) ?? []),
        ]);

        // Only a partial that had no channel takes one; a row never moves
        if (client.messages.getUnderlyingObject(event.id).channelId == null) {
          client.messages.updateUnderlyingObject(
            event.id,
            "channelId",
            channelId,
          );
        }

        client.emit("messageUpdate", message, previousMessage);
      }
      break;
    }
    case "MessageDelete": {
      if (isEncryptedRow(client, event.id)) break;

      // Emitted for every deletion, cached or not, so views that only hold
      // ids or counts (the forum list) can still react to it.
      client.emit("messageDeleteId", event.id, event.channel);

      if (client.messages.getOrPartial(event.id)) {
        const message = client.messages.getUnderlyingObject(event.id);
        client.emit("messageDelete", message);
        client.messages.delete(event.id);
      }
      break;
    }
    case "BulkMessageDelete": {
      batch(() =>
        client.emit(
          "messageDeleteBulk",
          event.ids
            .map((id) => {
              if (client.messages.has(id) && !isEncryptedRow(client, id)) {
                const message = client.messages.getUnderlyingObject(id);
                client.messages.delete(id);
                return message!;
              }

              return undefined!;
            })
            .filter((x) => x),
          client.channels.get(event.channel),
        ),
      );
      break;
    }
    case "MessageReact": {
      if (isEncryptedRow(client, event.id)) break;
      const message = client.messages.getOrPartial(event.id);
      if (message) {
        const reactions = message.reactions;
        const set = reactions.get(event.emoji_id)!;
        if (set) {
          if (set.has(event.user_id)) return;
          set.add(event.user_id);
        } else {
          reactions.set(event.emoji_id, new ReactiveSet([event.user_id]));
        }

        client.emit(
          "messageReactionAdd",
          message,
          event.user_id,
          event.emoji_id,
        );
      }
      break;
    }
    case "MessageUnreact": {
      if (isEncryptedRow(client, event.id)) break;
      const message = client.messages.getOrPartial(event.id);
      if (message) {
        const set = message.reactions.get(event.emoji_id);
        if (set?.has(event.user_id)) {
          if (
            set.size === 1 &&
            !message.interactions?.reactions?.includes(event.emoji_id)
          ) {
            message.reactions.delete(event.emoji_id);
          } else {
            set.delete(event.user_id);
          }
        } else if (!client.messages.isPartial(event.id)) {
          return;
        }

        client.emit(
          "messageReactionRemove",
          message,
          event.user_id,
          event.emoji_id,
        );
      }
      break;
    }
    case "MessageRemoveReaction": {
      if (isEncryptedRow(client, event.id)) break;
      const message = client.messages.getOrPartial(event.id);
      if (message) {
        const reactions = message.reactions;
        if (reactions.has(event.emoji_id)) {
          reactions.delete(event.emoji_id);
        } else if (!client.messages.isPartial(event.id)) {
          return;
        }

        client.emit("messageReactionRemoveEmoji", message, event.emoji_id);
      }
      break;
    }
    case "ChannelCreate": {
      if (!client.channels.has(event._id)) {
        const channel = client.channels.getOrCreate(event._id, event, true);
        if (channel.isThread) {
          client.emit("threadCreate", channel);
        }
      }
      // One-way, cached or not (plan D1): a full object
      client.applyProtectedFlag(
        event._id,
        (event as { protected?: unknown }).protected,
        true,
      );
      client.applyE2eeOnlyFlag(
        event._id,
        (event as { e2ee_only?: unknown }).e2ee_only,
      );
      applyProtectedHistory(
        client,
        event._id,
        (event as { protected_history?: unknown }).protected_history,
      );
      break;
    }
    case "ChannelUpdate": {
      const channel = client.channels.getOrPartial(event.id);
      if (channel) {
        const previousChannel = {
          ...client.channels.getUnderlyingObject(event.id),
        };

        const changes = hydrate("channel", event.data, client, false);
        // `protected` is one-way: never applied from the partial itself
        // (an explicit false must not lower it); see applyProtectedFlag below
        delete (changes as Partial<typeof changes>).protected;
        // `e2eeOnly` is one-way too: see applyE2eeOnlyFlag below
        delete (changes as Partial<typeof changes>).e2eeOnly;
        // `protectedHistory` lands through applyProtectedHistory below, so
        // a malformed value never erases the one held (it is never in
        // `clear`)
        delete (changes as Partial<typeof changes>).protectedHistory;

        if (event.clear) {
          for (const remove of event.clear) {
            // "Tags" is an additive FieldsChannel variant the generated
            // stoat-api union predates.
            switch (remove as string) {
              case "Description":
                changes["description"] = undefined;
                break;
              case "DefaultPermissions":
                changes["defaultPermissions"] = undefined;
                break;
              case "Icon":
                changes["icon"] = undefined;
                break;
              case "Tags":
                changes["tags"] = [];
                break;
            }
          }
        }

        client.channels.updateUnderlyingObject(event.id, changes);
        client.noteChannelServer(event.id);
        // A partial: absent changes nothing, true sets and pins, an explicit
        // false on a protected channel is reported as stripped (plan D1)
        client.applyProtectedFlag(
          event.id,
          (event.data as { protected?: unknown }).protected,
          false,
        );
        // Absent or false changes nothing; true marks a cached group
        client.applyE2eeOnlyFlag(
          event.id,
          (event.data as { e2ee_only?: unknown }).e2ee_only,
        );
        // After the flag, so a protect that carries a wipe strips, then
        // purges (S4, design 9.5 "Wipe purge")
        applyProtectedHistory(
          client,
          event.id,
          (event.data as { protected_history?: unknown }).protected_history,
        );
        client.emit("channelUpdate", channel, previousChannel);
      } else {
        // Not cached: still pin a channel the server reports protected
        client.applyProtectedFlag(
          event.id,
          (event.data as { protected?: unknown }).protected,
          false,
        );
        // And still purge its cached rows on a wipe
        applyProtectedHistory(
          client,
          event.id,
          (event.data as { protected_history?: unknown }).protected_history,
        );
      }
      break;
    }
    case "ChannelDelete": {
      if (client.channels.getOrPartial(event.id)) {
        const channel = client.channels.getUnderlyingObject(event.id);
        client.emit("channelDelete", channel);
        client.channels.delete(event.id);
      }
      break;
    }
    case "ChannelGroupJoin": {
      const channel = client.channels.getOrPartial(event.id);
      if (channel) {
        if (!channel.recipientIds.has(event.user)) {
          channel.recipientIds.add(event.user);
        } else if (!client.channels.isPartial(event.id)) {
          return;
        }

        client.emit(
          "channelGroupJoin",
          channel,
          await client.users.fetch(event.user),
        );
      }
      break;
    }
    case "ChannelGroupLeave": {
      const channel = client.channels.getOrPartial(event.id);
      if (channel) {
        if (channel.recipientIds.has(event.user)) {
          channel.recipientIds.delete(event.user);
        } else if (!client.channels.isPartial(event.id)) {
          return;
        }

        client.emit(
          "channelGroupLeave",
          channel,
          client.users.getOrPartial(event.user)!,
        );
      }
      break;
    }
    case "ChannelStartTyping": {
      const channel = client.channels.getOrPartial(event.id);
      if (channel) {
        if (!channel.typingIds.has(event.user)) {
          channel.typingIds.add(event.user);

          clearTimeout(channel._typingTimers[event.user]);
          channel._typingTimers[event.user] = setTimeout(
            () =>
              handleEvent(
                client,
                { ...event, type: "ChannelStopTyping" },
                setReady,
              ),
            4000,
          ) as never;

          client.emit(
            "channelStartTyping",
            channel,
            client.users.getOrPartial(event.user)!,
          );
        }
      }
      break;
    }
    case "ChannelStopTyping": {
      const channel = client.channels.getOrPartial(event.id);
      if (channel) {
        if (channel.typingIds.has(event.user)) {
          channel.typingIds.delete(event.user);

          clearTimeout(channel._typingTimers[event.user]);
          delete channel._typingTimers[event.user];

          client.emit(
            "channelStopTyping",
            channel,
            client.users.getOrPartial(event.user)!,
          );
        }
      }
      break;
    }
    case "ChannelAck": {
      const channel = client.channels.getOrPartial(event.id);
      if (channel) {
        // The event reaches every session of the user who read the channel,
        // so this is how a read made on another device clears the badge
        // here. Until it was applied, the badge stayed lit until a reload
        // pulled the server's pointer.
        if (client.options.syncUnreads && event.user === client.user?.id) {
          client.channelUnreads.acknowledge(event.id, event.message_id);
        }

        client.emit("channelAcknowledged", channel, event.message_id);
      }
      break;
    }
    case "ThreadMemberJoin": {
      const channel = client.channels.getOrPartial(event.id);
      if (channel) {
        if (!channel.threadMembers.has(event.user)) {
          channel.threadMembers.add(event.user);
        } else if (!client.channels.isPartial(event.id)) {
          return;
        }

        client.emit("threadMemberJoin", channel, event.user);
      }
      break;
    }
    case "ThreadMemberLeave": {
      const channel = client.channels.getOrPartial(event.id);
      if (channel) {
        if (channel.threadMembers.has(event.user)) {
          channel.threadMembers.delete(event.user);
        } else if (!client.channels.isPartial(event.id)) {
          return;
        }

        client.emit("threadMemberLeave", channel, event.user);
      }
      break;
    }
    case "ServerCreate": {
      batch(() => {
        // Cached or not, and before any channel of it is stored
        client.applyServerProtectedMode(
          event.server._id,
          (event.server as { protected_mode?: unknown }).protected_mode,
          true,
        );

        if (!client.servers.has(event.server._id)) {
          for (const channel of event.channels) {
            client.channels.getOrCreate(channel._id, channel);
          }

          client.servers.getOrCreate(event.server._id, event.server, true);
        }

        // One-way, cached or not (plan D1): full channel objects. Applied
        // for an already-cached server too, since an invite or discovery
        // join caches the server from its response before this event lands
        for (const channel of event.channels) {
          client.applyProtectedFlag(
            channel._id,
            (channel as { protected?: unknown }).protected,
            true,
          );
          applyProtectedHistory(
            client,
            channel._id,
            (channel as { protected_history?: unknown }).protected_history,
          );
        }
      });
      break;
    }
    case "ServerProtectionChanged": {
      if (typeof event.server_id === "string") {
        client.emit("serverProtectionChanged", event.server_id);
      }
      break;
    }
    case "ServerUpdate": {
      // One-way, cached or not; kept out of the changes applied below
      client.applyServerProtectedMode(
        event.id,
        (event.data as { protected_mode?: unknown }).protected_mode,
        false,
      );
      const server = client.servers.getOrPartial(event.id);
      if (server) {
        const previousServer = {
          ...client.servers.getUnderlyingObject(event.id),
        };

        const changes = hydrate("server", event.data, client, false);
        delete (changes as Partial<typeof changes>).protectedMode;

        if (event.clear) {
          for (const remove of event.clear) {
            switch (remove) {
              case "Banner":
                changes["banner"] = undefined;
                break;
              case "Categories":
                changes["categories"] = undefined;
                break;
              case "SystemMessages":
                changes["systemMessages"] = undefined;
                break;
              case "Description":
                changes["description"] = undefined;
                break;
              case "Icon":
                changes["icon"] = undefined;
                break;
              case "VoiceRegion" as string:
                changes["voiceRegion"] = undefined;
                break;
              // NOTE: the remove-enum variant is `AfkChannel`, the field is
              // `afk_channel_id`. The backend only ever clears these through
              // `clear`, never through the partial, so this switch is the
              // sole path by which a cleared AFK designation reaches a client.
              case "AfkChannel" as string:
                changes["afkChannelId"] = undefined;
                break;
              case "AfkTimeout" as string:
                changes["afkTimeout"] = undefined;
                break;
              // NOTE: the remove-enum variant is `GuestVoiceChannel`, the
              // field is `guest_voice_channel`.
              case "GuestVoiceChannel" as string:
                changes["guestVoiceChannelId"] = undefined;
                break;
            }
          }
        }

        client.servers.updateUnderlyingObject(event.id, changes);
        client.noteServerChannels(event.id);
        client.emit("serverUpdate", server, previousServer);
      }
      break;
    }
    case "ServerDelete": {
      const server = client.servers.getOrPartial(event.id);
      if (server) {
        // TODO: server should tell us if it's a leave or delete on our end
        server.$delete();
      }
      break;
    }
    case "ServerRoleUpdate": {
      const server = client.servers.getOrPartial(event.id);
      if (server) {
        const role = server.roles.get(event.role_id) ?? {};
        server.roles.set(
          event.role_id,
          new ServerRole(client, server.id, event.role_id, {
            ...role,
            ...event.data,
          } as never),
        );

        client.emit("serverRoleUpdate", server, event.role_id, role as never);
      }
      break;
    }
    case "ServerRoleDelete": {
      const server = client.servers.getOrPartial(event.id);
      if (server) {
        let role = {};
        const roles = server.roles;
        if (roles.has(event.role_id)) {
          role = roles.get(event.role_id) as never;
          roles.delete(event.role_id);
        } else if (!client.servers.isPartial(event.id)) {
          return;
        }

        client.emit("serverRoleDelete", server, event.role_id, role as never);
      }
      break;
    }
    case "ServerMemberJoin": {
      const id = {
        server: event.id,
        user: event.user,
      };

      if (!client.serverMembers.hasByKey(id)) {
        if (!client.users.has(id.user)) {
          if (client.options.eagerFetching) {
            await client.users.fetch(id.user);
          }
        }

        client.emit(
          "serverMemberJoin",
          client.serverMembers.getOrCreate(id, {
            _id: id,
            joined_at: new Date().toUTCString(),
          }),
        );
      }
      break;
    }
    case "ServerMemberUpdate": {
      const member = client.serverMembers.getOrPartial(event.id);
      if (member) {
        const previousMember = {
          ...client.serverMembers.getUnderlyingObject(
            event.id.server + event.id.user,
          ),
        };

        const changes = hydrate("serverMember", event.data, client, false);

        if (event.clear) {
          for (const remove of event.clear) {
            switch (remove) {
              case "Nickname":
                changes["nickname"] = undefined;
                break;
              case "Avatar":
                changes["avatar"] = undefined;
                break;
              case "Roles":
                changes["roles"] = [];
                break;
              case "Timeout":
                changes["timeout"] = undefined;
                break;
              // Clearing either voice override restores its default, which is
              // "not muted" / "not deafened". Without these the badge stuck
              // on for a member un-muted through the `remove` shape.
              case "CanPublish":
                changes["canPublish"] = true;
                break;
              case "CanReceive":
                changes["canReceive"] = true;
                break;
            }
          }
        }

        client.serverMembers.updateUnderlyingObject(
          event.id.server + event.id.user,
          changes as never,
        );

        client.emit("serverMemberUpdate", member, previousMember);
      }
      break;
    }
    case "ServerMemberLeave": {
      if (event.user && event.user === client.user!.id) {
        handleEvent(
          client,
          {
            type: "ServerDelete",
            id: event.id,
          },
          setReady,
        );

        return;
      }

      const id = {
        server: event.id,
        user: event.user,
      };

      if (client.serverMembers.getOrPartial(id)) {
        const member = client.serverMembers.getUnderlyingObject(
          id.server + id.user,
        );

        client.emit("serverMemberLeave", member);
        client.serverMembers.delete(id.server + id.user);
      }
      break;
    }
    case "UserUpdate": {
      const user = client.users.getOrPartial(event.id);
      if (user) {
        const previousUser = {
          ...client.users.getUnderlyingObject(event.id),
        };

        // Privacy settings are the session user's own: never taken from an
        // update of anyone else
        const data = { ...event.data } as typeof event.data & {
          privacy?: unknown;
        };
        if (event.id !== client.user?.id) delete data.privacy;

        const changes = hydrate(
          "user",
          data as typeof event.data,
          client,
          false,
        );

        if (event.clear) {
          for (const remove of event.clear) {
            // widened: stale upstream API types lack StatusActivity
            switch (remove as string) {
              case "Avatar":
                changes["avatar"] = undefined;
                break;
              case "DisplayName":
                changes["displayName"] = undefined;
                break;
              case "StatusPresence":
                changes["status"] = {
                  ...(previousUser.status ?? {}),
                  ...(changes["status"] ?? {}),
                  presence: undefined,
                };
                break;
              case "StatusText":
                changes["status"] = {
                  ...(previousUser.status ?? {}),
                  ...(changes["status"] ?? {}),
                  text: undefined,
                };
                break;
              case "StatusActivity":
                changes["status"] = {
                  ...(previousUser.status ?? {}),
                  ...(changes["status"] ?? {}),
                  activity: undefined,
                };
                break;
              case "Connections":
                changes["connections"] = [];
                break;
              case "Pronouns":
                changes["pronouns"] = undefined;
                break;
              case "NameStyle":
                changes["nameStyle"] = undefined;
                break;
              case "CustomBadge":
                changes["customBadge"] = undefined;
                break;
              case "Cipher":
                changes["cipher"] = undefined;
                break;
              // The server does not send this yet: an upgraded guest
              // reconnects and Ready drops the status. Handled here so a
              // later server that clears it in an update is understood.
              case "Guest":
                changes["guestInfo"] = undefined;
                break;
            }
          }
        }

        client.users.updateUnderlyingObject(event.id, changes as never);
        client.emit("userUpdate", user, previousUser);
      }
      break;
    }
    case "UserRelationship": {
      const previousRelationship = client.users.has(event.user._id)
        ? client.users.getUnderlyingObject(event.user._id).relationship
        : undefined;

      if (
        client.users.has(event.user._id) &&
        !client.users.isPartial(event.user._id)
      ) {
        handleEvent(
          client,
          {
            type: "UserUpdate",
            id: event.user._id,
            data: {
              relationship: event.user.relationship!,
              // Forwarded UNCONDITIONALLY: accept/reject/block rewrite the
              // relationship without a note, serialized as an ABSENT key —
              // the explicit undefined here is what clears the stale note.
              relationship_note: (
                event.user as { relationship_note?: string }
              ).relationship_note,
            } as never,
          },
          setReady,
        );
      } else {
        // The event carries the full user; insert it so relationships with
        // users we haven't cached (e.g. a friend request from a stranger)
        // show up without a reload.
        client.users.getOrCreate(event.user._id, event.user);
      }

      // A block starting or ending changes whether message status is on in
      // a direct message with this user, and the server sends no status
      // event for it: what is stored is no longer known
      if (
        [previousRelationship, event.status, event.user.relationship].some(
          (status) => status === "Blocked" || status === "BlockedOther",
        )
      ) {
        for (const channel of client.channels.values()) {
          if (
            channel.type === "DirectMessage" &&
            channel.recipientIds.has(event.user._id) &&
            event.user._id !== client.user?.id
          ) {
            client.clearChannelStatus(channel.id);
          }
        }
      }
      break;
    }
    case "UserPresence": {
      handleEvent(
        client,
        {
          type: "UserUpdate",
          id: event.id,
          data: {
            online: event.online,
          },
        },
        setReady,
      );
      break;
    }
    case "UserSettingsUpdate": {
      client.emit("userSettingsUpdate", event.id, event.update);
      break;
    }
    case "UserPlatformWipe": {
      batch(() => {
        handleEvent(
          client,
          {
            type: "BulkMessageDelete",
            channel: "0",
            ids: client.messages
              .toList()
              .filter((message) => message.authorId === event.user_id)
              .map((message) => message.id),
          },
          setReady,
        );

        handleEvent(
          client,
          {
            type: "UserUpdate",
            id: event.user_id,
            data: {
              username: `Deleted User`,
              online: false,
              flags: event.flags,
              badges: 0,
              relationship: "None",
            },
            clear: ["Avatar", "StatusPresence", "StatusText"],
          },
          setReady,
        );
      });

      break;
    }
    case "EmojiCreate": {
      if (!client.emojis.has(event._id)) {
        client.emojis.getOrCreate(event._id, event, true);
      }
      break;
    }
    case "EmojiDelete": {
      if (client.emojis.getOrPartial(event.id)) {
        const emoji = client.emojis.getUnderlyingObject(event.id);
        client.emit("emojiDelete", emoji);
        client.emojis.delete(event.id);
      }
      break;
    }
    case "Auth": {
      // TODO: implement DeleteSession and DeleteAllSessions
      break;
    }
    case "VoiceChannelJoin": {
      const channel = client.channels.getOrPartial(event.id);
      if (channel) {
        channel.voiceParticipants.set(
          event.state.id,
          new VoiceParticipant(client, event.state),
        );
        client.emit("voiceChannelJoin", channel, event.state.id);
      }
      break;
    }
    case "VoiceChannelLeave": {
      const channel = client.channels.getOrPartial(event.id);
      if (channel) {
        channel.voiceParticipants.delete(event.user);
        client.emit("voiceChannelLeave", channel, event.user);
      }
      break;
    }
    case "VoiceCallDeclined": {
      // A pure re-emit. Declining is not leaving: the user was never in the
      // call, so the roster in `voiceParticipants` is left alone. Only a
      // channel already in the cache is reported; a partial is never made
      // for it.
      const channel = client.channels.get(event.channel_id);
      if (channel) {
        client.emit(
          "voiceCallDeclined" satisfies keyof Events,
          channel,
          event.user_id,
          event.call_id,
        );
      }
      break;
    }
    case "VoiceChannelMove": {
      // Published on the DESTINATION channel's topic only (voice-ingress,
      // `.p(to)`). Observers of the source get the server's own
      // `VoiceChannelLeave` for `from`, so none is synthesized here, and no
      // voiceChannelJoin is emitted for the move. That Leave may arrive
      // before or after this event; both orders converge on the same
      // rosters, since both delete the user from `from` and deleting an
      // absent entry is a no-op. This event still clears `from` itself,
      // because the Leave can be late or lost.
      //
      // Each half is applied on its own: `getOrPartial` returns undefined
      // when the channel is unknown and partials are off, and leaving the
      // user rendered in a channel they are no longer in is the visible bug,
      // so the half we can resolve is still worth doing. Both halves go in
      // one batch so no observer sees the user in both channels or neither.
      const fromChannel = client.channels.getOrPartial(event.from);
      const toChannel = client.channels.getOrPartial(event.to);
      batch(() => {
        fromChannel?.voiceParticipants.delete(event.user);
        toChannel?.voiceParticipants.set(
          event.user,
          new VoiceParticipant(client, event.state),
        );
      });

      // Caches first, emit after: consumers read the channel state as it is
      // AFTER the event. Only the destination is needed to be meaningful
      // (the source travels as an id), so a cached destination is enough.
      if (toChannel) {
        client.emit("voiceChannelMove", toChannel, event.user, event.from);
      }
      break;
    }
    case "UserVoiceStateUpdate": {
      const channel = client.channels.getOrPartial(event.channel_id);
      if (channel) {
        channel.voiceParticipants.get(event.id)?.update(event.data);
        // todo: event
      }
      break;
    }
    case "UserMoveVoiceChannel": {
      // A pure re-emit, no cache mutation. The roster belongs to the
      // channel-topic `VoiceChannelMove` above; touching `voiceParticipants`
      // here would double-apply it for the moved user.
      //
      // The server publishes this to the ONE session recorded as owning the
      // call in `from`, but this library still does not gate: it cannot see
      // which connection it holds, so the consumer's move policy decides
      // (`connNonce` when present, else connected to `from`). A token's
      // presence is not an in-call signal, and its absence is normal (the
      // consumer then joins `to` through the regular join route). The token
      // is a live SFU credential: pass it through, never log it (the debug
      // log goes through `redactEventForLog`).
      //
      // `|| undefined` so consumers have ONE absent value to test: an absent
      // key, an explicit null and an empty string all arrive as undefined.
      // An empty URL, token, device or nonce names nothing.
      //
      // `satisfies keyof Events`: `emit` has a catch-all `string` overload,
      // so a stale or misspelled event name would compile and leave every
      // listener deaf. This pins the name to the declared event.
      client.emit("voiceMoveRequested" satisfies keyof Events, {
        node: event.node,
        url: event.url || undefined,
        deviceId: event.device_id || undefined,
        connNonce: event.conn_nonce || undefined,
        from: event.from,
        to: event.to,
        token: event.token || undefined,
      });
      break;
    }
    case "RemoteControlOffered": {
      // Private to the target. Transient — the offer lives server-side
      // behind a short TTL, so nothing is cached here.
      client.emit("remoteControlOffered", {
        channelId: event.channel_id,
        offerId: event.offer_id,
        sharerId: event.sharer_id,
        targetId: event.target_id,
        sharerEphemeralPub: event.sharer_ephemeral_pub,
        rcSessionId: event.rc_session_id,
      });
      break;
    }
    case "RemoteControlDeclined": {
      client.emit("remoteControlDeclined", {
        channelId: event.channel_id,
        offerId: event.offer_id,
        sharerId: event.sharer_id,
        targetId: event.target_id,
      });
      break;
    }
    case "RemoteControlAccepted": {
      // Private to the sharer; carries the controller's ephemeral public
      // key, which stays opaque here — the native layer consumes it.
      client.emit("remoteControlAccepted", {
        channelId: event.channel_id,
        offerId: event.offer_id,
        grantId: event.grant_id,
        sharerId: event.sharer_id,
        controllerId: event.controller_id,
        controllerEphemeralPub: event.controller_ephemeral_pub,
      });
      break;
    }
    case "RemoteControlActive": {
      client.emit("remoteControlActive", {
        channelId: event.channel_id,
        sharerId: event.sharer_id,
        controllerId: event.controller_id,
      });
      break;
    }
    case "RemoteControlEnded": {
      client.emit("remoteControlEnded", {
        channelId: event.channel_id,
        sharerId: event.sharer_id,
        reason: event.reason,
      });
      break;
    }
    case "CallControlRequest": {
      client.emit("callControlRequest", {
        channelId: event.channel_id,
        requesterId: event.requester_id,
        sharerId: event.sharer_id,
      });
      break;
    }
    case "UserSlowmodes": {
      for (const slowmode of event.slowmodes) {
        client.setSlowmode(slowmode.channel_id, slowmode);
      }
      client.emit("userSlowmodes");
      break;
    }
    case "ReportCreate": {
      // Broadcast on the global topic; only privileged (moderator) sessions
      // are subscribed to it, so receiving this event means the current user
      // is a moderator and a new report has landed.
      client.emit("reportCreate", {
        id: event._id,
        authorId: event.author_id,
        contentType: event.content.type,
        contentId: event.content.id,
        reason: event.content.report_reason,
      });
      break;
    }
    case "CalendarEventCreate": {
      if (client.calendarEvents.refuses(event.event)) break;
      const instance = client.calendarEvents.upsert(event.event);
      client.emit("calendarEventCreate", instance);
      break;
    }
    case "CalendarEventUpdate": {
      if (client.calendarEvents.refuses(event.event)) break;
      // Full-object merge over a complete hydrated event; also carries
      // soft-cancel (event.cancelled === true).
      const instance = client.calendarEvents.upsert(event.event);
      client.emit("calendarEventUpdate", instance);
      // A channel-scoped event whose channel we cannot resolve is one the viewer
      // lost visibility of (the server tells the OLD topic about a move by
      // re-pointing the event at its new channel). Drop it AFTER the emit —
      // listeners (the calendar grid) still refetch, but we never cache a card
      // that 403s on open.
      if (event.event.channel && !client.channels.get(event.event.channel)) {
        client.calendarEvents.delete(event.event._id);
      }
      break;
    }
    case "CalendarEventInvite": {
      if (client.calendarEvents.refuses(event.event)) break;
      const instance = client.calendarEvents.upsert(event.event);
      client.emit("calendarEventInvite", instance);
      break;
    }
    case "InteractionCreate": {
      // Bot-facing (this event only arrives on the bot's own private topic;
      // it carries the single-use response token). Transient — no collection.
      client.emit("interactionCreate", event.interaction);
      break;
    }
    case "InteractionEphemeralMessage": {
      // An ephemeral interaction response (arrives only on this user's
      // private topic; never persisted server-side — gone on reload). It
      // enters the local message collection so it renders like any other
      // message, but deliberately skips the lastMessageId bump and
      // unread/mention processing: acks must never reference it.
      const message = event.message;
      // As with Message: a trusted id never arrives this way, so it must not
      // create a row that would be shown as decrypted.
      if (isEncryptedRow(client, message._id)) break;
      // Never encrypted, so never taken in a Protected server
      if (client.refusesPlainRow(message)) break;
      // Live as well: never revealed, never stashed (S4, R-W4-17)
      stripLiveProtectedRow(client, message);
      if (!client.messages.has(message._id)) {
        const instance = batch(() => {
          if (message.member) {
            client.serverMembers.getOrCreate(message.member._id, message.member);
          }

          if (message.user) {
            client.users.getOrCreate(message.user._id, message.user);
          }

          delete message.member;
          delete message.user;

          // Create WITHOUT the collection's messageCreate emit: the local
          // ephemeral marker must be stamped first, so listeners (e.g. the
          // notification worker) see isEphemeral === true. Hydration never
          // reads `ephemeral` from wire data — this is the only place that
          // sets it.
          const instance = client.messages.getOrCreate(message._id, message);
          client.messages.updateUnderlyingObject(
            message._id,
            "ephemeral",
            true,
          );
          return instance;
        });

        client.emit("messageCreate", instance);
        client.emit("interactionEphemeral", instance);
      }
      break;
    }
    case "PollVoteUpdate":
    case "PollClose": {
      // Count-only aggregate update on the channel topic — ballots (voter
      // identities) are never broadcast. Only meaningful if the carrying
      // message is cached; a cold render re-hydrates via fetchPoll instead.
      const message = client.messages.getOrPartial(event.message_id);
      // A protected row carries no poll; its state is never stamped (D25)
      if (
        message &&
        isProtectedRowEvent(client, message.channelId, event.message_id)
      ) {
        break;
      }
      if (message && message.poll?.id === event.id) {
        const current = client.messages.getUnderlyingObject(
          event.message_id,
        ).pollState;

        // Final results are final: a straggling count update that lost a
        // race with the close must not mutate them.
        if (current?.closed && event.type === "PollVoteUpdate") break;

        client.messages.updateUnderlyingObject(event.message_id, "pollState", {
          hydrated: false,
          myVotes: undefined,
          ...current,
          counts: event.counts,
          totalVotes: event.total_votes,
          closed: event.type === "PollClose" ? true : (current?.closed ?? false),
        });

        client.emit(
          event.type === "PollClose" ? "pollClose" : "pollVoteUpdate",
          message,
        );
      }
      break;
    }
    case "SoftresReserveUpdate": {
      // Per-reserve delta on the channel topic. Only meaningful if the
      // carrying message is cached; a cold render re-hydrates via the
      // bulk softres fetch instead.
      const message = client.messages.getOrPartial(event.message_id);
      // A protected row carries no sheet; its state is never stamped (D25)
      if (
        message &&
        isProtectedRowEvent(client, message.channelId, event.message_id)
      ) {
        break;
      }
      if (message && message.softres?.id === event.id) {
        const current = client.messages.getUnderlyingObject(
          event.message_id,
        ).softresState;

        // A locked sheet's reserves are final (the server rejects writes
        // once locked): a straggling reserve update that lost a race with
        // the lock must not mutate them.
        if (current?.locked) break;

        // Merge the per-item deltas into the cached full map, when this
        // viewer has one (an explicit 0 removes the key — the full-model
        // convention omits zero-count items). Without a cached map there
        // is nothing sound to merge into; the aggregate total still
        // updates below.
        let itemCounts = current?.itemCounts;
        if (itemCounts && event.changed_item_counts) {
          itemCounts = { ...itemCounts };
          for (const [item, count] of Object.entries(
            event.changed_item_counts,
          )) {
            if (count === 0) delete itemCounts[item];
            else itemCounts[item] = count;
          }
        }

        // Upsert / drop the row in the cached visible list, when present.
        let reserves = current?.reserves;
        if (reserves) {
          if (event.reserve) {
            const row = event.reserve;
            const index = reserves.findIndex(
              (existing) => existing.user_id === row.user_id,
            );
            reserves =
              index === -1
                ? [...reserves, row]
                : reserves.map((existing, at) =>
                    at === index ? row : existing,
                  );
          } else if (event.removed_user) {
            reserves = reserves.filter(
              (existing) => existing.user_id !== event.removed_user,
            );
          }
        }

        // This user's own row can change from another session; visible
        // sheets carry it in the event (hidden sheets omit rows entirely —
        // the own-session REST response keeps `myReserve` fresh there, and
        // a hidden-sheet cross-session consumer must refetch; see the
        // `softresReserveUpdate` docs). Both operands must be defined —
        // `undefined === undefined` must never match.
        let myReserve = current?.myReserve;
        const selfId = client.user?.id;
        if (selfId && event.reserve && event.reserve.user_id === selfId) {
          myReserve = event.reserve;
        } else if (selfId && event.removed_user === selfId) {
          myReserve = undefined;
        }

        client.messages.updateUnderlyingObject(
          event.message_id,
          "softresState",
          {
            locked: false,
            hydrated: false,
            ...current,
            totalReserves: event.total_reserves,
            itemCounts,
            reserves,
            myReserve,
          },
        );

        client.emit("softresReserveUpdate", message);
      }
      break;
    }
    case "SoftresSheetUpdate": {
      // Settings / lock / event-cancel fan-out carrying the full
      // public-gated model (incl. the fresh definition — the message-
      // embedded copy stays stale by design).
      const message = client.messages.getOrPartial(event.message_id);
      // A protected row carries no sheet; its state is never stamped (D25)
      if (
        message &&
        isProtectedRowEvent(client, message.channelId, event.message_id)
      ) {
        break;
      }
      if (message && message.softres?.id === event.id) {
        const current = client.messages.getUnderlyingObject(
          event.message_id,
        ).softresState;

        client.messages.updateUnderlyingObject(
          event.message_id,
          "softresState",
          {
            ...softresStateFromWire(event.sheet),
            // The broadcast has no viewer, so `my_reserve` is never
            // populated — preserve this user's own cached row rather
            // than clearing it.
            myReserve: current?.myReserve,
            hydrated: current?.hydrated ?? false,
          },
        );

        client.emit("softresSheetUpdate", message);
      }
      break;
    }
    case "SoundboardSound": {
      // A soundboard sound was triggered in a voice call (channel topic).
      // Transient — carries no audio, only the public sound id. Played
      // locally by the voice store only if this client is in that call.
      client.emit("soundboardSound", {
        channelId: event.channel_id,
        soundId: event.id,
        serverId: event.server_id,
        emoji: event.emoji,
      });
      break;
    }
    case "CallCaption": {
      // One finalized caption line from a speaker in a voice call, fanned to
      // the call's participants over their private topics. Transient and
      // never stored; the voice store renders it only while we are in that
      // call. Note the server sends finals only — interim recognizer results
      // stay on the speaker's own screen. Not from a call in a Protected
      // server, where nobody sends any.
      if (client.isInPinnedServer(event.channel_id)) break;
      client.emit("callCaption", {
        channelId: event.channel_id,
        identity: event.identity,
        userId: event.user_id,
        text: event.text,
        lang: event.lang,
      });
      break;
    }
    case "CallAnnotation": {
      // A batch of ink drawn on a screen-sharer's surface. OTHER-addressed
      // (unlike captions): both identities are server-resolved and the
      // sharer's consent allowlist was enforced server-side before this
      // fanned out. Transient — the voice store renders and fades it, only
      // while this client is in that call. Not in a Protected server, as with
      // captions.
      if (client.isInPinnedServer(event.channel_id)) break;
      client.emit("callAnnotation", {
        channelId: event.channel_id,
        annotatorIdentity: event.annotator_identity,
        annotatorId: event.annotator_id,
        targetIdentity: event.target_identity,
        targetId: event.target_id,
        strokes: event.strokes,
        seq: event.seq,
      });
      break;
    }
    case "CallAnnotationConsent": {
      client.emit("callAnnotationConsent", {
        channelId: event.channel_id,
        sharerId: event.sharer_id,
        allowed: event.allowed,
      });
      break;
    }
    case "WatchSessionUpdate": {
      // Private topic: reaches every session of this user; the store drops
      // anything not for the call it is connected to. Not in a Protected
      // server, as with captions.
      if (client.isInPinnedServer(event.channel_id)) break;
      client.emit("watchSessionUpdate", {
        channelId: event.channel_id,
        session: event.session,
      });
      break;
    }
    case "WatchSessionEnd": {
      client.emit("watchSessionEnd", {
        channelId: event.channel_id,
        id: event.id,
      });
      break;
    }
    case "MessageScheduled": {
      // Author-private (this user's own pending queue, another session may
      // have scheduled it). Its text is readable, so not in a Protected server.
      if (client.refusesPlainRow({ channel: event.message.channel })) break;
      client.scheduledMessages.set(event.message._id, event.message);
      client.emit("scheduledMessageCreate", event.message);
      break;
    }
    case "MessageScheduleCancelled": {
      client.scheduledMessages.delete(event.id);
      client.emit("scheduledMessageCancel", event.id, event.channel);
      break;
    }
    case "ScheduledMessageFailed": {
      client.scheduledMessages.delete(event.id);
      client.emit("scheduledMessageFail", event.id, event.channel, event.reason);
      break;
    }
    case "ChannelFollowCreate": {
      // Received on the TARGET server topic (full follow). No dedicated
      // collection — emitted straight through for any interested UI.
      client.emit("channelFollowCreate", event.follow);
      break;
    }
    case "ChannelFollowDelete": {
      client.emit("channelFollowDelete", {
        id: event.id,
        sourceChannel: event.source_channel,
        targetChannel: event.target_channel,
      });
      break;
    }
    case "ChannelFollowersUpdate": {
      // Privacy-trimmed refetch signal on the SOURCE server topic — the
      // source-side followers UI refetches the ManageChannel-gated list.
      client.emit("channelFollowersUpdate", event.channel);
      break;
    }
    // "Import from Discord" job progress, delivered on the initiating user's
    // private topic. No collection — the app-level import worker owns the
    // state (the modal may be dismissed while the job runs).
    case "DiscordImportProgress": {
      client.emit("discordImportProgress", {
        jobId: event.job_id,
        stage: event.stage,
        done: event.done,
        total: event.total,
      });
      break;
    }
    case "DiscordImportComplete": {
      // `ServerCreate` is emitted by the worker BEFORE this, so the server
      // collection is already hydrated by the time we navigate to it.
      client.emit("discordImportComplete", {
        jobId: event.job_id,
        serverId: event.server_id,
        inviteCode: event.invite_code,
      });
      break;
    }
    case "DiscordImportFailed": {
      client.emit("discordImportFailed", {
        jobId: event.job_id,
        error: event.error,
      });
      break;
    }
    case "ProtBalanceUpdate": {
      // Two postings can publish out of order: keep only the newest account version
      if (event.version <= client.protBalanceVersion) break;
      client.protBalanceVersion = event.version;
      client.emit("protBalanceUpdate", event.balance, event.version);
      break;
    }
    case "ProtTankUpdate": {
      // Same rule as REST reads: an older (version, balance_version) of the
      // stored tank is dropped; an absent tank removes the entry
      client.setProtTank(event.channel, event.tank);
      if (event.tank && client.protTanks.get(event.channel) !== event.tank) {
        break;
      }
      client.emit("protTankUpdate", event.channel, event.tank);
      break;
    }
    case "CalendarEventRsvp": {
      const instance = client.calendarEvents.get(event.rsvp.event);
      if (instance) {
        // Authoritative only for the caller's OWN row; other users' counts are
        // refreshed by the open detail via fetchWithContext (no delta drift).
        if (event.rsvp.user === client.user?.id) {
          client.calendarEvents.updateUnderlyingObject(event.rsvp.event, {
            myRsvp: event.rsvp.status,
          } as never);
        }
        client.emit("calendarEventRsvp", instance, event.rsvp);
      }
      break;
    }
    case "ChannelStatus": {
      // Only the other person's pointers in a cached 1:1 direct message of
      // this user are kept: never this user's own, never a third party's,
      // never another kind of channel
      const self = client.user?.id;
      if (
        !self ||
        typeof event.user !== "string" ||
        event.user === self ||
        typeof event.enabled !== "boolean" ||
        !client.channels.has(event.channel)
      ) {
        break;
      }

      const channel = client.channels.getUnderlyingObject(event.channel);
      if (
        channel.channelType !== "DirectMessage" ||
        !channel.recipientIds.has(self) ||
        !channel.recipientIds.has(event.user)
      ) {
        break;
      }

      // Pointers only move forward; `enabled: false` clears them. Counted,
      // so a status read already in flight cannot undo it
      client.applyChannelStatusEvent(event.channel, {
        enabled: event.enabled,
        deliveredTo: event.delivered_to,
        openedTo: event.opened_to,
      });
      break;
    }
    case "E2EEMessage":
    case "E2EEDeviceCreate":
    case "E2EEDeviceDelete":
    case "E2EEChallenge":
    case "E2EEClaimResult":
    // Media E2EE (MLS, slice 6): the join-intent trigger and the
    // commit/Welcome envelope pushes. Same opaque-relay contract — routed to
    // the active call session's sink inside the bridge; no adapter/session =
    // no-op and the envelopes stay queued + unacked server-side.
    case "MlsJoinRequested":
    case "MlsCommit":
    case "MlsWelcome":
    case "MlsCtl":
    // Protected channels (S2, design 7.5): a seats / Text group change hint
    // on the channel topic. Same relay; no adapter = no-op. A refetch
    // trigger only, never a security input.
    case "ProtectedChannelChanged": {
      // Forwarded verbatim to the native-layer bridge; ciphertext and key
      // material are opaque to this library. No adapter (web) = no-op —
      // envelopes stay queued server-side for the user's real devices.
      client.e2ee?.onEvent(event);
      break;
    }
  }
}
