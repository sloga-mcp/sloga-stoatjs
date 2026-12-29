import type { Accessor, Setter } from "solid-js";
import { batch, createSignal, untrack } from "solid-js";

import { ReactiveMap } from "@solid-primitives/map";
import { ReactiveSet } from "@solid-primitives/set";
import { AsyncEventEmitter } from "@vladfrangu/async_event_emitter";
import { API } from "stoat-api";
import type {
  DataLogin,
  LimitsConfig,
  RevoltConfig,
  Role,
  UserLimits,
} from "stoat-api";

import type { CalendarEvent, EventRsvpData } from "./classes/CalendarEvent.js";
import type { Channel } from "./classes/Channel.js";
import type { ChannelFollowData } from "./classes/ChannelFollow.js";
import type {
  DiscordImportJobData,
  ImportSource,
} from "./classes/DiscordImport.js";
import type { E2EEAdapter } from "./classes/E2EE.js";
import type { Emoji } from "./classes/Emoji.js";
import type { InteractionCreateEvent } from "./classes/Interaction.js";
import type { Message } from "./classes/Message.js";
import type { ScheduledMessageData } from "./classes/ScheduledMessage.js";
import type { Server } from "./classes/Server.js";
import type { ServerMember } from "./classes/ServerMember.js";
import type {
  SoftResCatalogResponse,
  SoftResData,
  SoftResRaidItemsResponse,
} from "./classes/SoftRes.js";
import type { User } from "./classes/User.js";
import { AccountCollection } from "./collections/AccountCollection.js";
import { BotCollection } from "./collections/BotCollection.js";
import { ChannelCollection } from "./collections/ChannelCollection.js";
import { ChannelUnreadCollection } from "./collections/ChannelUnreadCollection.js";
import { ChannelWebhookCollection } from "./collections/ChannelWebhookCollection.js";
import { EmojiCollection } from "./collections/EmojiCollection.js";
import { EventCollection } from "./collections/EventCollection.js";
import { MessageCollection } from "./collections/MessageCollection.js";
import { ServerCollection } from "./collections/ServerCollection.js";
import { ServerMemberCollection } from "./collections/ServerMemberCollection.js";
import { SessionCollection } from "./collections/SessionCollection.js";
import { UserCollection } from "./collections/UserCollection.js";
import {
  ConnectionState,
  EventClient,
  type EventClientOptions,
} from "./events/EventClient.js";
import {
  ProtocolV1,
  UserSlowmodes,
  handleEvent,
  stripLiveProtectedRow,
} from "./events/v1.js";
import type { HydratedChannel } from "./hydration/channel.js";
import type { HydratedEmoji } from "./hydration/emoji.js";
import {
  type HydratedMessage,
  PROTECTED_STRIPPED_KEYS,
} from "./hydration/message.js";
import type { HydratedServer } from "./hydration/server.js";
import type { HydratedServerMember } from "./hydration/serverMember.js";
import type { HydratedUser } from "./hydration/user.js";
import {
  EncryptedOnlyBlockedError,
  type GuardedWriteKind,
  PROTECTED_SERVER_REASON,
  SERVER_CHECKING_REASON,
  type ServerWriteKind,
} from "./lib/encryptedOnly.js";
import {
  type DirectMessageStatus,
  READY_DELIVERED_LIMIT,
  READY_DELIVERED_STAGGER_MS,
  isStatusPointer,
  mergeDirectMessageStatus,
} from "./lib/messageStatus.js";
import { carriesEncrypted, stripProtectedFlags } from "./lib/protected.js";
import {
  type PreProtectReveal,
  ProtectedHistoryState,
} from "./lib/protectedHistory.js";
import { ProtectedPinSet } from "./lib/protectedPins.js";
import { ProtectedServerPins } from "./lib/protectedServerPins.js";
import {
  RE_CHANNELS,
  RE_CUSTOM_EMOJI,
  RE_MENTIONS,
  RE_SPOILER,
} from "./lib/regex.js";
import type {
  DataPasskeySignupStart,
  PasskeyChallenge,
  PasskeyCredentialJSON,
  PasskeyInfo,
  PasskeyLoginResponse,
  PasskeyRecoverSecondFactor,
  ResponsePasskeyRecoverStart,
  ResponsePasskeyRegisterStart,
  ResponsePasskeySignupStart,
} from "./types/passkeys.js";
import type { ProtTankSummary } from "./types/prot.js";

export type Session = { _id: string; token: string; user_id: string } | string;

/**
 * Thrown by the last step of a passkey flow (sign-in, sign-up, recovery)
 * when this client already holds a session: the one it holds is left as it
 * is and the new one is not kept. Carries neither the reply nor a token.
 *
 * Thrown before anything is sent when the session is there already, and
 * after the server answered when it arrived while the request ran. In the
 * second case the server did make the new session (and, for a sign-up, the
 * account); it is just not used by this client.
 */
export class SessionAlreadyPresentError extends Error {
  constructor() {
    super("This client already has a session; the new one was not kept");
    this.name = "SessionAlreadyPresentError";
  }
}

/**
 * Per-account limits from the server configuration
 */
export type ConfigUserLimits = UserLimits;

/**
 * Limits from the server configuration
 */
export type ConfigLimits = LimitsConfig & {
  /**
   * Limits for accounts with the upload perk, same shape as `default`;
   * absent when the server has no perk limits configured
   */
  perk?: ConfigUserLimits;
};

/**
 * Server configuration, including fields newer than the published API types
 */
export type ClientConfiguration = RevoltConfig & {
  features: RevoltConfig["features"] & {
    limits: ConfigLimits;

    /**
     * Server kill switch for encrypted calls on iOS; absent on servers that
     * predate it
     */
    ios_call_e2ee?: boolean;

    /**
     * Message status (delivered / opened marks in 1:1 direct messages) is
     * on; absent on servers that predate it
     */
    message_status?: boolean;

    /**
     * Whether the server takes and enforces a disappearing timer
     * (`ephemeral`) on 1:1 direct messages; absent on servers that predate
     * it. Read through `Client.ephemeralDmSupported`
     */
    ephemeral_dm?: boolean;

    /**
     * What the server offers for encrypted text channels. Only the fields
     * for Protected servers are typed here; each is absent on servers that
     * predate it.
     */
    protected_channels?: {
      /** Whether Protected servers can be made here */
      servers?: boolean;
      /** Most text channels a Protected server holds */
      server_max_text_channels?: number;
      /** Sizes on offer: people seated at once and devices per person */
      server_sizes?: { seats: number; devices: number }[];
    };

    livekit: RevoltConfig["features"]["livekit"] & {
      /**
       * How long a call rings, in seconds, on every device; absent on
       * servers that predate it
       */
      call_ring_duration?: number;
    };
    // Typing only: the client reads this from `GET /` itself.
    e2ee?: {
      split_from?: boolean;
      /**
       * Encrypted-only chats: whether accounts may turn the setting on, and
       * whether the server refuses plain writes for accounts that have it.
       * Absent on servers that predate the feature.
       */
      only?: { available: boolean; enforced: boolean };
    };
  };
};

/**
 * The server moved this user from voice channel `from` to `to`, and is
 * telling the one session that owns the call. Emitted as `voiceMoveRequested`.
 *
 * The move may come from a moderator, from the server's idle (AFK) sweep, or
 * from the user moving themselves from the session that owns their call;
 * nothing on the wire says which.
 *
 * Delivered to ONE SESSION: the one the server recorded as owning this
 * user's participant in `from`. No other session of the user receives it. It
 * is sent BEFORE the source connection is evicted from `from`, so a client
 * that ignores it is left in no call at all.
 *
 * Camel-cased like the rest of this library's public surface (the wire
 * fields are `device_id` and `conn_nonce`). Every optional field is
 * `undefined` when it is absent, `null` or empty on the wire, so consumers
 * have ONE absent value to test.
 */
export type VoiceMoveRequest = {
  /**
   * Source voice channel id
   */
  from: string;

  /**
   * Destination voice channel id
   */
  to: string;

  /**
   * LiveKit node NAME (a key into the server's node config). Kept for wire
   * parity; it is NOT connectable. Dial `url`.
   */
  node: string;

  /**
   * `wss://` address of the destination node, the one to dial with `token`.
   * Absent when the node has no public URL.
   */
  url?: string;

  /**
   * Destination SFU token, minted for exactly the seat kind this session was
   * recorded as holding at its join: a bare token for a bare seat, or a
   * device token for the device named by `deviceId`.
   *
   * Absent whenever the server would not mint one for this session (a seat
   * kind it cannot read, a device revoked or bound to another session, media
   * E2EE off for a device seat, or a moved connection that is not the
   * recorded seat). The client then joins `to` through the regular join
   * route, which checks the binding itself. Never assume a token.
   *
   * A live SFU credential: never log it or forward it anywhere.
   */
  token?: string;

  /**
   * Device suffix of the identity `token` was minted for. ADDRESSING ONLY,
   * never a grant: absent means "not named", never "any device". Sent only
   * when the moved connection is proven to be this session's.
   */
  deviceId?: string;

  /**
   * The SOURCE connection's per-connection nonce: the LiveKit token attribute
   * `"conn"` of the connection being moved, never the new token's. When
   * present it IS the gate: act only on a matching connection (a connection
   * to `from` under another nonce was moved elsewhere).
   *
   * Absent, like `deviceId`, when the SFU reported none or the moved
   * connection is not proven to be this session's; the client then acts
   * when it is connected to `from`.
   */
  connNonce?: string;
};

/**
 * Events provided by the client
 */
export type Events = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  error: [error: any];

  connected: [];
  connecting: [];
  disconnected: [];
  ready: [];
  logout: [];

  policyChanges: [
    policyChanges: ProtocolV1["types"]["policyChange"][],
    acknowledge: () => Promise<void>,
  ];

  messageCreate: [message: Message];
  messageUpdate: [message: Message, previousMessage: HydratedMessage];
  messageDelete: [message: HydratedMessage];
  /**
   * Emitted for every message deletion, including messages this client has
   * not loaded (unlike `messageDelete`, which only fires for cached messages).
   */
  messageDeleteId: [id: string, channelId: string];
  messageDeleteBulk: [messages: HydratedMessage[], channel?: Channel];
  messageReactionAdd: [message: Message, userId: string, emoji: string];
  messageReactionRemove: [message: Message, userId: string, emoji: string];
  messageReactionRemoveEmoji: [message: Message, emoji: string];

  channelCreate: [channel: Channel];
  channelUpdate: [channel: Channel, previousChannel: HydratedChannel];
  channelDelete: [channel: HydratedChannel];
  channelGroupJoin: [channel: Channel, user: User];
  channelGroupLeave: [channel: Channel, user?: User];
  channelStartTyping: [channel: Channel, user?: User];
  channelStopTyping: [channel: Channel, user?: User];
  channelAcknowledged: [channel: Channel, messageId: string];

  threadCreate: [thread: Channel];
  threadMemberJoin: [thread: Channel, userId: string];
  threadMemberLeave: [thread: Channel, userId: string];

  serverCreate: [server: Server];
  serverUpdate: [server: Server, previousServer: HydratedServer];
  serverDelete: [server: HydratedServer];
  serverLeave: [server: HydratedServer];
  serverRoleUpdate: [server: Server, roleId: string, previousRole: Role];
  serverRoleDelete: [server: Server, roleId: string, role: Role];
  /**
   * Something about a Protected server's seats, channels or grant changed.
   * Carries only the server's id: read its state again to learn what. The
   * server may not be in the cache.
   */
  serverProtectionChanged: [serverId: string];

  serverMemberUpdate: [
    member: ServerMember,
    previousMember: HydratedServerMember,
  ];
  serverMemberJoin: [member: ServerMember];
  serverMemberLeave: [member: HydratedServerMember];

  userUpdate: [user: User, previousUser: HydratedUser];
  // ^ userRelationshipChanged: [user: User, previousRelationship: RelationshipStatus];
  // ^ userPresenceChanged: [user: User, previousPresence: boolean];
  userSettingsUpdate: [id: string, update: Record<string, [number, string]>];

  emojiCreate: [emoji: Emoji];
  emojiDelete: [emoji: HydratedEmoji];

  calendarEventCreate: [event: CalendarEvent];
  calendarEventUpdate: [event: CalendarEvent];
  calendarEventInvite: [event: CalendarEvent];
  calendarEventRsvp: [event: CalendarEvent, rsvp: EventRsvpData];

  /** Bot-facing: a slash command was invoked on this bot (private topic). */
  interactionCreate: [interaction: InteractionCreateEvent];

  /** A poll's aggregate counts changed (count-only; ballots never arrive). */
  pollVoteUpdate: [message: Message];

  /** A poll closed with final results. */
  pollClose: [message: Message];

  /**
   * A soft-reserve sheet's reserve rows / aggregate counts changed. On
   * HIDDEN sheets the event carries the new total only (rows and per-item
   * deltas are exactly what `hidden` conceals), so privileged viewers
   * (creator / ManageMessages) — and any viewer with their own row set
   * from another session — must refetch over REST to stay accurate.
   */
  softresReserveUpdate: [message: Message];

  /**
   * A soft-reserve sheet's settings or lock state changed. The applied
   * payload is the PUBLIC-gated model: on hidden sheets it clears the
   * cached `reserves` / `itemCounts` even for the leader, whose
   * privileged view must be refetched over REST on every one of these.
   */
  softresSheetUpdate: [message: Message];

  /**
   * An ephemeral interaction response addressed to this user (private
   * topic; never persisted — gone on reload). Also emitted as
   * `messageCreate` so message lists render it.
   */
  interactionEphemeral: [message: Message];

  /** This user scheduled a message (private topic; author-only). */
  scheduledMessageCreate: [row: ScheduledMessageData];

  /**
   * A pending scheduled message was cancelled (by this user elsewhere, or
   * because its channel was deleted). Private topic; author-only.
   */
  scheduledMessageCancel: [id: string, channelId: string];

  /**
   * A scheduled message could not be delivered (permanent — permissions
   * revoked, channel gone, or fire-time validation failed).
   */
  scheduledMessageFail: [id: string, channelId: string, reason: string];

  /**
   * A target channel started following an announcement channel (full follow;
   * delivered on the target server topic).
   */
  channelFollowCreate: [follow: ChannelFollowData];

  /** A follow was severed (target server topic). */
  channelFollowDelete: [
    ref: { id: string; sourceChannel: string; targetChannel: string },
  ];

  /**
   * A source announcement channel's follower set changed — a privacy-trimmed
   * refetch signal (source server topic; no target ids). Carries the source
   * channel id so the followers UI can refetch the gated list.
   */
  channelFollowersUpdate: [channelId: string];

  voiceChannelJoin: [channel: Channel, userId: string];
  voiceChannelLeave: [channel: Channel, userId: string];

  /**
   * `userId` declined the ringing call `callId` in `channel`.
   *
   * For the signed-in user's own id it means "stop ringing on this device":
   * they declined on one of their sessions, and every session is told. For
   * the other person in a direct message it means "your call was declined".
   *
   * It can fire more than once for the same decline, and it also reaches the
   * session that declined, so a listener must be safe to run twice. No other
   * event carries a call id; match on the channel when none is known.
   */
  voiceCallDeclined: [channel: Channel, userId: string, callId: string];

  /**
   * A user was moved into `channel` from another voice channel
   * (`fromChannelId`).
   *
   * Published on the DESTINATION channel's topic only. Observers of the
   * source get the server's own `voiceChannelLeave` for `fromChannelId`,
   * which may arrive before or after this event; both orders converge on the
   * same rosters, since both delete the user from the source and deleting an
   * absent entry is a no-op.
   *
   * The rosters of whichever of the two channels are cached are already
   * updated when this fires. It fires only when the destination is cached.
   */
  voiceChannelMove: [channel: Channel, userId: string, fromChannelId: string];

  /**
   * THIS session is being moved to another voice channel (see
   * `VoiceMoveRequest` for who receives it, how it addresses a connection,
   * and when it carries a token). A token does not mean this connection is
   * in the call: decide with the client's move policy. The token is a live
   * SFU credential: never log it or forward it anywhere.
   */
  voiceMoveRequested: [event: VoiceMoveRequest];

  /**
   * A soundboard sound was triggered in a voice call (channel topic).
   * Carries only the public sound id — the voice store plays the clip
   * locally if this client is currently in that call.
   */
  soundboardSound: [
    detail: {
      channelId: string;
      soundId: string;
      serverId: string;
      emoji?: string;
    },
  ];

  /**
   * One finalized live caption from a speaker in a voice call, fanned to the
   * call's participants over their private topics (NOT the channel topic —
   * that boundary is ViewChannel, which would hand a live transcript to
   * text-channel lurkers who never joined).
   *
   * `identity` is the speaker's SFU identity, resolved server-side, and is
   * what the caption overlay keys off. Finals only: interim recognizer
   * results never leave the speaker's own machine.
   *
   * Like every private topic this reaches EVERY session of this user,
   * including ones not in the call — the voice store scopes it to the
   * active channel.
   */
  callCaption: [
    detail: {
      channelId: string;
      identity: string;
      userId: string;
      text: string;
      lang: string;
    },
  ];

  /**
   * A batch of annotation strokes drawn on a screen-sharer's surface
   * (private topic, fanned to the call's members). Both identities are
   * server-resolved; the sharer's draw-consent allowlist was enforced
   * server-side. Stroke points are fixed-point integers 0..=10000 over the
   * surface's unit square. Reaches EVERY session of this user — the voice
   * store scopes to the active call. Attribution is server-ASSERTED, not
   * transport-proven: never present it as verified.
   */
  callAnnotation: [
    detail: {
      channelId: string;
      annotatorIdentity: string;
      annotatorId: string;
      targetIdentity: string;
      targetId: string;
      strokes: { points: number[]; color: number; width: number }[];
      seq: number;
    },
  ];

  /**
   * A sharer's draw-consent allowlist changed. `allowed` is the COMPLETE
   * new list; empty means revoked — drop that sharer's strokes at once and
   * hide the draw affordance.
   */
  callAnnotationConsent: [
    detail: {
      channelId: string;
      sharerId: string;
      allowed: string[];
    },
  ];

  /**
   * A voice channel's watch-together session was created or its control
   * state changed — the COMPLETE session (private topic; reaches every
   * session of this user, so receivers scope to the call they are in).
   */
  watchSessionUpdate: [
    detail: {
      channelId: string;
      session: import("./lib/watch.js").WatchSessionData;
    },
  ];

  /** The watch-together session in a voice channel ended. */
  watchSessionEnd: [detail: { channelId: string; id: string }];

  /**
   * A sharer offered this user remote control of their machine (private
   * topic; the target only). Ships dark behind the server's
   * `remote_control` feature flag.
   *
   * `sharerEphemeralPub` / `rcSessionId` are OPAQUE base64 carried for the
   * native key agreement — never parse or derive from them here.
   *
   * The private topic reaches EVERY session of this user, including ones
   * not in the call; the server's accept route is what enforces that the
   * responding session is the live participant.
   */
  remoteControlOffered: [
    detail: {
      channelId: string;
      offerId: string;
      sharerId: string;
      targetId: string;
      sharerEphemeralPub: string;
      rcSessionId: string;
    },
  ];

  /** A control offer this user made was declined (private; sharer only). */
  remoteControlDeclined: [
    detail: {
      channelId: string;
      offerId: string;
      sharerId: string;
      targetId: string;
    },
  ];

  /**
   * A control offer this user made was accepted (private; sharer only).
   * Carries the controller's opaque ephemeral public key — the return path
   * of the key agreement.
   */
  remoteControlAccepted: [
    detail: {
      channelId: string;
      offerId: string;
      grantId: string;
      sharerId: string;
      controllerId: string;
      controllerEphemeralPub: string;
    },
  ];

  /**
   * Redacted third-party visibility: a control session is active in this
   * channel and between whom (channel topic; no grant id, nothing
   * actionable). Clear the indicator on `remoteControlEnded` with the same
   * (channelId, sharerId) key.
   */
  remoteControlActive: [
    detail: { channelId: string; sharerId: string; controllerId: string },
  ];

  /** A control session ended (channel topic). */
  remoteControlEnded: [
    detail: { channelId: string; sharerId: string; reason: string },
  ];

  /**
   * A call participant asked this user for a control turn (private topic;
   * the sharer only). `requesterId` is stamped server-side from the
   * authenticated asker — but the event is still only a SUGGESTION for the
   * rotation-queue UI: it grants nothing, and every actual turn runs the
   * full offer→accept→arm path with its native dialog.
   *
   * Like every private topic this reaches EVERY session of this user,
   * including ones not in the call — receivers scope to the live call and
   * to `sharerId === client.user.id`.
   */
  callControlRequest: [
    detail: { channelId: string; requesterId: string; sharerId: string },
  ];

  userSlowmodes: [];

  /**
   * A Discord import advanced a stage (private topic; owner-only).
   *
   * `stage` is an OPAQUE server string — never switch on it exhaustively.
   * `total` is legitimately `0` while a stage is indeterminate, so guard
   * before dividing.
   */
  discordImportProgress: [
    progress: { jobId: string; stage: string; done: number; total: number },
  ];

  /** A Discord import finished; the server exists and the invite is live. */
  discordImportComplete: [
    result: { jobId: string; serverId: string; inviteCode: string },
  ];

  /** A Discord import failed permanently; `error` is already user-safe. */
  discordImportFailed: [failure: { jobId: string; error: string }];

  /**
   * The session user's Prot wallet balance changed. Only the newest account
   * `version` is emitted; equal or older versions are dropped.
   */
  protBalanceUpdate: [balance: number, version: number];

  /**
   * A Protected channel's fuel tank changed (`tank` set) or went away
   * (`undefined`). Emitted after {@link Client.protTanks} is updated; an
   * older version of the stored tank is dropped and not emitted.
   */
  protTankUpdate: [channelId: string, tank: ProtTankSummary | undefined];

  reportCreate: [
    report: {
      id: string;
      authorId: string;
      contentType: "Message" | "Server" | "User";
      contentId: string;
      reason: string;
    },
  ];
};

/**
 * Client options object
 */
export type ClientOptions = Partial<EventClientOptions> & {
  /**
   * Base URL of the API server
   */
  baseURL: string;

  /**
   * Whether to allow partial objects to emit from events
   * @default false
   */
  partials: boolean;

  /**
   * Whether to eagerly fetch users and members for incoming events
   * @default true
   * @deprecated
   */
  eagerFetching: boolean;

  /**
   * Whether to automatically sync unreads information
   * @default false
   */
  syncUnreads: boolean;

  /**
   * Whether to reconnect when disconnected
   * @default true
   */
  autoReconnect: boolean;

  /**
   * Whether to rewrite sent messages that include identifiers such as @silent
   * @default true
   */
  messageRewrites: boolean;

  /**
   * Retry delay function
   * @param retryCount Count
   * @returns Delay in seconds
   * @default (2^x-1) ±20%
   */
  retryDelayFunction(retryCount: number): number;

  /**
   * Check whether a channel is muted
   * @param channel Channel
   * @return Whether it is muted or through inheritance
   * @default false
   */
  channelIsMuted(channel: Channel): boolean;

  /**
   * Check whether a channel is exclusively muted (irrespective of server)
   * @param channel Channel
   * @return Whether it is exclusively muted
   * @default false
   */
  channelExclusiveMuted(channel: Channel): boolean;
};

/**
 * Whether a channel type is a private chat, which belongs to no server.
 */
function isPrivateChannelType(type: string | undefined): boolean {
  return (
    type === "SavedMessages" || type === "DirectMessage" || type === "Group"
  );
}

/**
 * Stoat.js Clients
 */
export class Client extends AsyncEventEmitter<Events> {
  readonly account;
  readonly bots;
  readonly calendarEvents;
  readonly channels;
  readonly channelUnreads;
  readonly channelWebhooks;
  readonly emojis;
  readonly messages;
  readonly servers;
  readonly serverMembers;
  readonly sessions;
  readonly users;
  readonly userSlowmodes;
  /**
   * The current user's pending scheduled messages, keyed by row id.
   * Author-private and ephemeral: populated by
   * {@link Channel.fetchScheduledMessages} on channel mount and kept live
   * by the `scheduledMessage*` events.
   */
  readonly scheduledMessages;

  readonly api: API;
  readonly options: ClientOptions;
  readonly events: EventClient<1>;

  configuration: ClientConfiguration | undefined;
  #session: Session | undefined;
  user: User | undefined;

  /**
   * Native E2EE bridge, set by the embedding app on platforms with a
   * native crypto layer (desktop/Android). When present, every direct
   * message send is routed through it first — see `E2EEAdapter`.
   */
  e2ee: E2EEAdapter | undefined;

  /**
   * Set by the embedding app to refuse plain (not end-to-end encrypted)
   * writes. Called before the request, and before a plain upload, by every
   * method that writes plain content into a channel, for every channel
   * type; it throws (an `EncryptedOnlyBlockedError`) to refuse and the
   * request is then never made. A send the E2EE adapter handled does not
   * call it. Unset, nothing changes.
   *
   * Writes into a Protected server are refused by the client itself, before
   * this is asked (see {@link Client.plainWriteRefusal}).
   */
  plainWriteGuard?: (channel: Channel, kind: GuardedWriteKind) => void;

  /**
   * The twin of {@link plainWriteGuard} for writes that name a server and
   * no channel, such as a calendar event.
   */
  plainServerWriteGuard?: (serverId: string, kind: ServerWriteKind) => void;

  /**
   * Channel ids this device has seen protected (one-way, persisted per user
   * by the SDK itself; loaded at the top of Ready). See
   * {@link Client.isProtectedChannel}.
   */
  readonly protectedPins = new ProtectedPinSet();

  /**
   * Servers this device has seen Protected and the channels it saw in them
   * (one-way, persisted per user by the SDK itself; loaded at the top of
   * Ready). A server on it takes no plain write from this client and shows
   * no row that isn't encrypted, whatever the server reports later.
   */
  readonly protectedServers: ProtectedServerPins = new ProtectedServerPins({
    heldServerOf: (channelId) => this.#heldServerOf(channelId),
    onChange: () => this.#dropPlainRows(),
  });

  /**
   * Verified reveal of pre-protect rows (S4): which plaintext rows of a
   * protected channel keep their server fields. In memory only, and written
   * only through {@link Client.revealPreProtectRows} and
   * {@link Client.purgePreProtectRows}; with nothing set every such row is
   * stored stripped.
   */
  readonly protectedHistory = new ProtectedHistoryState();

  /**
   * Channel -> every server that lists it now or did so earlier in this
   * session. In memory only; nothing is ever taken out, so a list changed
   * later frees no channel.
   */
  readonly #listedIn = new ReactiveMap<string, readonly string[]>();

  /**
   * Channels stored or changed since this connection was begun, or since its
   * Ready (see {@link Client.dropMissingChannels}).
   */
  readonly #freshChannels = new Set<string>();

  /**
   * Channels whose server object most recently STRIPPED `protected` this
   * session (see {@link Client.isProtectedFlagStripped}). In memory only.
   */
  readonly #protectedFlagStripped = new ReactiveSet<string>();
  /** @internal Newest ProtBalanceUpdate version seen (0 = none); see events/v1.ts */
  protBalanceVersion = 0;

  /**
   * Passkeys of the signed-in account. Every call needs a session and
   * rejects with the parsed API error body (see {@link Client.#apiReq}).
   *
   * The SDK never runs a WebAuthn ceremony: `options` go to the embedding
   * app as the server sent them, and `credential` goes to the server as the
   * app gave it. Sign-in with a passkey is {@link Client.passkeyLoginStart}.
   */
  readonly passkeys = {
    /**
     * Fetch the account's passkeys
     * @returns Passkeys
     */
    list: async (): Promise<PasskeyInfo[]> =>
      (await this.#apiReq("GET", "/auth/passkey")) as PasskeyInfo[],

    /**
     * Start adding a passkey. Run the ceremony with the returned options,
     * then give its result to `registerFinish`. Takes no MFA ticket: the
     * ticket goes with `registerFinish`.
     *
     * `ticket_required` in the answer says whether `registerFinish` will
     * need one. When it is false (a first passkey on an account made by
     * Google or Apple sign-in, or with no usable password, from a session
     * that signed in a few minutes ago) call `registerFinish` with no
     * ticket and ask for no password. It is a hint: the server decides again
     * at finish. An answer without the field reads as true.
     * @returns Challenge id, WebAuthn creation options (JSON form) and
     * whether the finish step needs an MFA ticket
     */
    registerStart: async (): Promise<ResponsePasskeyRegisterStart> => {
      const data = (await this.#apiReq(
        "POST",
        "/auth/passkey/register/start",
      )) as PasskeyChallenge & { ticket_required?: unknown };

      // Only a plain false lifts the ticket
      return { ...data, ticket_required: data.ticket_required !== false };
    },

    /**
     * Finish adding a passkey
     * @param challengeId Challenge id from `registerStart`
     * @param credential Result of the ceremony (JSON form), sent as given
     * @param name Name to show for the passkey
     * @param ticket Valid MFA ticket token. Leave it out only when
     * `registerStart` answered `ticket_required: false`; otherwise leaving
     * it out rejects with `NotPrivileged`.
     * @returns The new passkey
     */
    registerFinish: async (
      challengeId: string,
      credential: PasskeyCredentialJSON,
      name?: string,
      ticket?: string,
    ): Promise<PasskeyInfo> =>
      (await this.#apiReq(
        "POST",
        "/auth/passkey/register/finish",
        {
          challenge_id: challengeId,
          credential,
          name,
        },
        ticket === undefined ? undefined : { "X-MFA-Ticket": ticket },
      )) as PasskeyInfo,

    /**
     * Rename a passkey. Takes no MFA ticket.
     * @param id Passkey id
     * @param name New name
     * @returns The renamed passkey
     */
    rename: async (id: string, name: string): Promise<PasskeyInfo> =>
      (await this.#apiReq("PATCH", `/auth/passkey/${encodeURIComponent(id)}`, {
        name,
      })) as PasskeyInfo,

    /**
     * Remove a passkey
     * @param id Passkey id
     * @param ticket Valid MFA ticket token
     */
    remove: async (id: string, ticket: string): Promise<void> => {
      await this.#apiReq(
        "DELETE",
        `/auth/passkey/${encodeURIComponent(id)}`,
        undefined,
        { "X-MFA-Ticket": ticket },
      );
    },

    /**
     * Start a passkey ceremony to prove it is you. Run the ceremony with
     * the returned options, then create an MFA ticket with
     * `{ passkey_response: { challenge_id, credential } }`
     * (see `MFA.createTicket`).
     * @returns Challenge id and WebAuthn request options (JSON form)
     */
    assertStart: async (): Promise<PasskeyChallenge> =>
      (await this.#apiReq(
        "POST",
        "/auth/passkey/assert/start",
      )) as PasskeyChallenge,
  };

  /**
   * Fuel tank summaries by channel id, from `ProtTankUpdate` events and REST
   * reads (written only through {@link Client.setProtTank}). No entry = no
   * tank known. Reactive (Solid); not persisted.
   */
  readonly protTanks = new ReactiveMap<string, ProtTankSummary>();

  /**
   * Message status of 1:1 direct messages by channel id: whether it is on
   * between the two people and how far the OTHER person's apps received and
   * opened the channel. Filled by `ChannelStatus` events and
   * {@link Channel.fetchStatus}, written only through
   * {@link Client.setChannelStatus}. No entry = not known. Reactive (Solid);
   * not persisted.
   */
  readonly channelStatus = new ReactiveMap<string, DirectMessageStatus>();
  /** See {@link Client.channelStatusChanges} */
  readonly #channelStatusChanges = new Map<string, number>();
  /** Server `last_message_id` of each direct message in the last Ready */
  readonly #readyDirectMessages = new Map<string, string>();
  /** Message status turned off for this session (see disableMessageStatus) */
  readonly #messageStatusOff: Accessor<boolean>;
  readonly #setMessageStatusOff: Setter<boolean>;

  readonly ready: Accessor<boolean>;
  #setReady: Setter<boolean>;

  readonly configured: Accessor<boolean>;
  #setConfigured: Setter<boolean>;

  readonly connectionFailureCount: Accessor<number>;
  #setConnectionFailureCount: Setter<number>;
  #reconnectTimeout: number | undefined;
  #slowmodeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * Create Stoat.js Client
   */
  constructor(
    options?: Partial<ClientOptions>,
    configuration?: ClientConfiguration,
  ) {
    super();

    this.options = {
      baseURL: "https://stoat.chat/api",
      partials: false,
      eagerFetching: true,
      syncUnreads: false,
      autoReconnect: true,
      messageRewrites: true,
      /**
       * Retry delay function
       * @param retryCount Count
       * @returns Delay in seconds
       */
      retryDelayFunction(retryCount) {
        return (Math.pow(2, retryCount) - 1) * (0.8 + Math.random() * 0.4);
      },
      /**
       * Check whether a channel is muted
       * @param channel Channel
       * @return Whether it is muted
       */
      channelIsMuted() {
        return false;
      },
      /**
       * Check whether a channel is exclusively muted (irrespective of server)
       * @param channel Channel
       * @return Whether it is exclusively muted
       * @default false
       */
      channelExclusiveMuted() {
        return false;
      },
      ...options,
    };

    this.configuration = configuration;

    this.api = new API({
      baseURL: this.options.baseURL,
    });

    const [configured, setConfigured] = createSignal(
      configuration !== undefined,
    );
    this.configured = configured;
    this.#setConfigured = setConfigured;

    this.#fetchConfiguration();

    const [messageStatusOff, setMessageStatusOff] = createSignal(false);
    this.#messageStatusOff = messageStatusOff;
    this.#setMessageStatusOff = setMessageStatusOff;

    const [ready, setReady] = createSignal(false);
    this.ready = ready;
    this.#setReady = setReady;

    const [connectionFailureCount, setConnectionFailureCount] = createSignal(0);
    this.connectionFailureCount = connectionFailureCount;
    this.#setConnectionFailureCount = setConnectionFailureCount;

    this.account = new AccountCollection(this);
    this.bots = new BotCollection(this);
    this.calendarEvents = new EventCollection(this);
    this.channels = new ChannelCollection(this);
    this.channelUnreads = new ChannelUnreadCollection(this);
    this.channelWebhooks = new ChannelWebhookCollection(this);
    this.emojis = new EmojiCollection(this);
    this.messages = new MessageCollection(this);
    this.servers = new ServerCollection(this);
    this.serverMembers = new ServerMemberCollection(this);
    this.sessions = new SessionCollection(this);
    this.users = new UserCollection(this);
    this.userSlowmodes = new ReactiveMap<string, UserSlowmodes>();
    this.scheduledMessages = new ReactiveMap<string, ScheduledMessageData>();

    this.events = new EventClient(1, "json", this.options);
    this.events.on("error", (error) => this.emit("error", error));
    this.events.on("state", (state) => {
      switch (state) {
        case ConnectionState.Connected:
          batch(() => {
            this.servers.forEach((server) => server.resetSyncStatus());
            this.#setConnectionFailureCount(0);
            this.emit("connected");
          });
          break;
        case ConnectionState.Connecting:
          this.#freshChannels.clear();
          this.emit("connecting");
          break;
        case ConnectionState.Disconnected:
          this.emit("disconnected");
          if (this.options.autoReconnect) {
            this.#reconnectTimeout = setTimeout(
              () => this.connect(),
              this.options.retryDelayFunction(this.connectionFailureCount()) *
                1e3,
            ) as never;

            this.#setConnectionFailureCount((count) => count + 1);
          }
          break;
      }
    });

    this.events.on("event", (event) =>
      handleEvent(this, event, this.#setReady),
    );

    // A read made in the debounce window before a reload or a tab close
    // would otherwise never reach the server. The hook holds the client
    // weakly: the app builds a fresh Client on every logout and account
    // switch, and a strong reference here would keep each dead one, with
    // its whole object graph, alive for the life of the page.
    if (typeof window !== "undefined") {
      const ref = new WeakRef(this);
      window.addEventListener("pagehide", () => ref.deref()?.flushAcks());
    }
  }

  /**
   * Store a channel's fuel tank summary in {@link Client.protTanks}, or drop
   * it (`undefined` = the channel has no tank, e.g. a REST `NotFound`). Used
   * by `ProtTankUpdate` and by REST reads.
   *
   * Events and reads can arrive out of order, so a summary of the SAME tank
   * replaces the stored one only if its `(version, balance_version)` is
   * lexicographically equal or newer. A summary of a different tank (another
   * `tank_id`) always replaces it: a channel's replacement tank starts again
   * at version 0, and comparing versions across tanks would pin a stale tank
   * whose removal this client missed.
   * @param channelId Channel id
   * @param tank Tank summary, or `undefined` for no tank
   */
  setProtTank(channelId: string, tank: ProtTankSummary | undefined): void {
    if (!tank) {
      this.protTanks.delete(channelId);
      return;
    }

    // Untracked: a caller in an effect must not subscribe to the key it writes
    const stored = untrack(() => this.protTanks.get(channelId));
    if (
      stored &&
      stored.tank_id === tank.tank_id &&
      (tank.version < stored.version ||
        (tank.version === stored.version &&
          tank.balance_version < stored.balance_version))
    ) {
      return;
    }

    this.protTanks.set(channelId, tank);
  }

  /**
   * Whether the server offers message status (`features.message_status`).
   * While it does not, nothing about message status is sent. Reactive
   * (Solid) through {@link Client.configured}.
   */
  messageStatusSupported(): boolean {
    return (
      !this.#messageStatusOff() &&
      this.configured() &&
      this.configuration?.features.message_status === true
    );
  }

  /**
   * Turn message status off for the rest of this client's life: the server
   * answered `FeatureDisabled` for it, or the client is being dropped. From
   * then on {@link Client.messageStatusSupported} is false, and every stored
   * status is forgotten (counted, so no read in flight brings one back).
   * @internal
   */
  disableMessageStatus(): void {
    this.#setMessageStatusOff(true);
    for (const channelId of untrack(() => [...this.channelStatus.keys()])) {
      this.clearChannelStatus(channelId);
    }
  }

  /**
   * Stop everything about message status on this client for good: turn it
   * off (see {@link Client.disableMessageStatus}), forget the last Ready's
   * direct messages, and drop every delivered and opened report still
   * waiting, its retries and the Ready pass's staggered reports (which wait
   * in the same per-channel windows). Call it when the app drops this
   * client, whether or not it calls {@link Client.logout} (which calls this
   * too).
   */
  stopMessageStatus(): void {
    this.disableMessageStatus();
    this.#readyDirectMessages.clear();
    for (const channel of this.channels.values()) {
      channel.cancelStatusReports();
    }
  }

  /**
   * Take in a Ready's channels for message status:
   * - Remember each direct message's server `last_message_id` for
   *   {@link Client.reportUnreadDelivered}. Never the cached
   *   `lastMessageId`: the E2EE layer seeds that with envelope ids.
   * - Mark every stored status stale: count it as changed, so a status read
   *   from before the reconnect is dropped and a later one wins, and forget
   *   a stored `enabled: false`, so an "off" that may have changed while
   *   away does not hold back the delivered reports.
   * @internal
   * @param channels The Ready's channel objects
   */
  noteReadyChannels(channels: readonly unknown[]): void {
    this.#readyDirectMessages.clear();
    for (const wire of channels) {
      const { _id, channel_type, last_message_id } = wire as {
        _id?: unknown;
        channel_type?: unknown;
        last_message_id?: unknown;
      };
      if (
        typeof _id === "string" &&
        channel_type === "DirectMessage" &&
        isStatusPointer(last_message_id)
      ) {
        this.#readyDirectMessages.set(_id, last_message_id);
      }
    }

    const stored = untrack(() => [...this.channelStatus.entries()]);
    for (const [channelId, status] of stored) {
      if (status.enabled === false) {
        this.clearChannelStatus(channelId);
      } else {
        this.#countChannelStatusChange(channelId);
      }
    }
  }

  /**
   * Report delivered for the direct messages left unread since the last
   * Ready: the {@link READY_DELIVERED_LIMIT} with the newest server
   * `last_message_id` (from that Ready's own channel objects), each with its
   * own window, spread {@link READY_DELIVERED_STAGGER_MS} apart. Every gate
   * of {@link Channel.noteDelivered} applies, so a direct message the E2EE
   * adapter does not call plain yet is skipped; call this again once it
   * does (it runs once per Ready on its own, before the adapter is ready on
   * a native cold start). Calling it again is safe: reports only move
   * forward. Needs `syncUnreads` (the read pointers decide what is unread).
   */
  reportUnreadDelivered(): void {
    untrack(() => {
      if (!this.options.syncUnreads || !this.messageStatusSupported()) return;

      const unread: { last: string; channel: Channel }[] = [];
      for (const [channelId, last] of this.#readyDirectMessages) {
        const read = this.channelUnreads.get(channelId)?.lastMessageId;
        if (read && read >= last) continue;

        const channel = this.channels.get(channelId);
        if (channel?.canReportStatus()) unread.push({ last, channel });
      }

      // The newest few only, spread out (see READY_DELIVERED_LIMIT)
      unread
        .sort((a, b) => (a.last < b.last ? 1 : a.last > b.last ? -1 : 0))
        .slice(0, READY_DELIVERED_LIMIT)
        .forEach(({ last, channel }, index) =>
          channel.noteDelivered(
            last,
            1500 + index * READY_DELIVERED_STAGGER_MS,
          ),
        );
    });
  }

  /**
   * How many times a channel's status was changed by an event or a clear.
   * {@link Channel.fetchStatus} drops a reply when this moved while the
   * request ran: what changed it is newer than the reply.
   * @internal
   * @param channelId Channel id
   */
  channelStatusChanges(channelId: string): number {
    return this.#channelStatusChanges.get(channelId) ?? 0;
  }

  /**
   * Apply a `ChannelStatus` event: counted as a change (see
   * {@link Client.channelStatusChanges}), then merged like
   * {@link Client.setChannelStatus}.
   * @internal
   * @param channelId Channel id
   * @param status Status from the event
   */
  applyChannelStatusEvent(
    channelId: string,
    status: DirectMessageStatus,
  ): void {
    this.#countChannelStatusChange(channelId);
    this.setChannelStatus(channelId, status);
  }

  /**
   * Forget a channel's status (not known any more), counted as a change.
   * Used when a block between the two people starts or ends: the server
   * sends no status event for that.
   * @internal
   * @param channelId Channel id
   */
  clearChannelStatus(channelId: string): void {
    this.#countChannelStatusChange(channelId);
    this.channelStatus.delete(channelId);
  }

  #countChannelStatusChange(channelId: string): void {
    this.#channelStatusChanges.set(
      channelId,
      this.channelStatusChanges(channelId) + 1,
    );
  }

  /**
   * Store a direct message's status in {@link Client.channelStatus}. Used by
   * `ChannelStatus` events and {@link Channel.fetchStatus}.
   *
   * Events and reads can arrive out of order, so while the stored status is
   * on, each pointer only moves forward (by ULID order). `enabled: false`
   * clears both pointers, and a status turned on again starts from what it
   * carries. A pointer that is not shaped like a message id is dropped.
   * @param channelId Channel id
   * @param status Status to merge in
   */
  setChannelStatus(channelId: string, status: DirectMessageStatus): void {
    // Untracked: a caller in an effect must not subscribe to the key it writes
    const stored = untrack(() => this.channelStatus.get(channelId));
    const next = mergeDirectMessageStatus(stored, status);
    if (next) this.channelStatus.set(channelId, next);
  }

  /**
   * Whether a channel is a Protected channel on this client: the server
   * reported it protected, or this device pinned it protected earlier (so
   * it holds for channels not loaded yet and survives a server that lowers
   * the flag). Gates the protected send arm, the stripping of server text
   * from rows, and the pin-only handling of message updates. Independent of
   * `e2ee`: with no adapter a protected send throws.
   * @param channelId Channel id
   */
  isProtectedChannel(channelId: string): boolean {
    return (
      this.channels.getUnderlyingObject(channelId).protected === true ||
      this.protectedPins.has(channelId)
    );
  }

  /**
   * The server a held channel object names; `undefined` for a private chat
   * and for a channel this client doesn't hold.
   */
  #heldServerOf(channelId: string): string | undefined {
    if (!this.channels.has(channelId)) return undefined;
    const channel = this.channels.getUnderlyingObject(channelId);
    if (isPrivateChannelType(channel.channelType)) return undefined;
    return channel.serverId;
  }

  /**
   * Every server a channel is tied to on this client: the one its object
   * names, the one this device remembers for it, those that list it, and the
   * same of its parent when it is a thread. A list can name any channel, so
   * two answers leave lists out. `named`: an object or this device's memory
   * tells a server. `incomplete`: they don't, for the parent or for a
   * channel that belongs in a server.
   */
  #serversOf(channelId: string): {
    ids: string[];
    named: boolean;
    incomplete: boolean;
  } {
    const pins = this.protectedServers;
    const named = (id: string) =>
      [
        this.channels.getUnderlyingObject(id).serverId,
        pins.serverOf(id),
      ].filter(
        (server): server is string => typeof server === "string" && !!server,
      );

    const { channelType, parentChannelId } =
      this.channels.getUnderlyingObject(channelId);
    const own = named(channelId);
    const parents = parentChannelId ? named(parentChannelId) : [];
    const listed = [channelId, parentChannelId].flatMap(
      (id) => (id && this.#listedIn.get(id)) || [],
    );
    return {
      ids: [...own, ...parents, ...listed],
      named: own.length + parents.length > 0,
      incomplete: parentChannelId
        ? !parents.length
        : channelType !== undefined &&
          !isPrivateChannelType(channelType) &&
          !own.length,
    };
  }

  /**
   * Whether a channel is in a server this device holds as Protected:
   * {@link Client.pinnedServerOf} tells one. A server channel or a thread
   * parent whose server can't be told counts too while any server is held as
   * Protected. Voice channels included; says nothing about whether the
   * channel itself is encrypted ({@link Client.isProtectedChannel}).
   * Reactive (Solid).
   * @param channelId Channel id
   */
  isInPinnedServer(channelId: string): boolean {
    const pins = this.protectedServers;
    if (!pins.any) return false;
    const { ids, incomplete } = this.#serversOf(channelId);
    return incomplete || ids.some((id) => pins.has(id));
  }

  /**
   * The Protected server a channel is tied to on this device: the one its
   * object names, the one remembered for it, one that lists it, or the same
   * of its thread parent. Unlike {@link ProtectedServerPins.serverOf} it also
   * answers for a listed channel whose object names another server. Reactive
   * (Solid).
   * @param channelId Channel id
   */
  pinnedServerOf(channelId: string): string | undefined {
    const pins = this.protectedServers;
    if (!pins.any) return undefined;
    return this.#serversOf(channelId).ids.find((id) => pins.has(id));
  }

  /**
   * Whether anything on this client says that a channel is, or once was, in
   * a server, whatever type its object claims now. Reactive (Solid).
   * @param channelId Channel id
   */
  seenInServer(channelId: string): boolean {
    return (
      this.#serversOf(channelId).ids.length > 0 ||
      !!this.channels.getUnderlyingObject(channelId).parentChannelId ||
      // Only a server's channel can be protected
      this.isProtectedChannel(channelId)
    );
  }

  /**
   * Whether a server lists a channel, or did so earlier in this session.
   * Reactive (Solid).
   * @internal
   * @param serverId Server id
   * @param channelId Channel id
   */
  isListedBy(serverId: string, channelId: string): boolean {
    return this.#listedIn.get(channelId)?.includes(serverId) === true;
  }

  /**
   * Drop the held channels of Protected servers that a Ready no longer has:
   * deleted while this client was away, or closed to this user. Announced as
   * any deleted channel. Threads of a dropped channel go with it, unless that
   * Ready has them. An ordinary server's channels stay held.
   *
   * Only the channel objects go. What this device holds of them stays: which
   * server they belong to, that they are protected, their encrypted rows.
   * One that comes back is judged by that, whatever it claims to be, so a
   * server gains no more by leaving a channel out than by deleting it.
   *
   * Kept are a channel tied to another Protected server as well, since it
   * shows that the servers disagree, and one stored or changed since this
   * connection was begun, which the Ready may be too old to have. A Ready
   * without any channel, or a server in it without a list, tells nothing.
   * @internal
   * @param servers The Ready's servers
   * @param channels The Ready's channels
   */
  dropMissingChannels(
    servers: readonly { _id: string; channels?: string[] }[] | undefined,
    channels: readonly { _id: string }[] | undefined,
  ): void {
    const fresh = new Set(this.#freshChannels);
    this.#freshChannels.clear();
    if (!channels?.length) return;

    const pins = this.protectedServers;
    const present = new Set(channels.map(({ _id }) => _id));
    for (const { _id: serverId, channels: list } of servers ?? []) {
      if (!pins.has(serverId) || !Array.isArray(list)) continue;

      const missing = this.channels.filter(
        ({ id }) =>
          !present.has(id) &&
          !fresh.has(id) &&
          this.#heldServerOf(id) === serverId &&
          pins.serverOf(id) === serverId &&
          this.#serversOf(id).ids.every(
            (other) => other === serverId || !pins.has(other),
          ),
      );
      const gone = new Set(
        missing.filter(({ isThread }) => !isThread).map(({ id }) => id),
      );
      for (const { id, isThread, parentChannelId } of missing) {
        if (isThread && gone.has(parentChannelId!)) gone.add(id);
      }

      for (const id of gone) {
        const channel = this.channels.get(id)!;
        // A pending timer could bring the channel back as a partial
        for (const timer of Object.values(channel._typingTimers)) {
          clearTimeout(timer);
        }
        channel._typingTimers = {};
        this.emit("channelDelete", this.channels.getUnderlyingObject(id));
        this.channels.delete(id);
      }

      // Deleting took the ids out of the list as well. One that is listed
      // still has its place there, for when the channel is opened again
      if (list.some((id) => gone.has(id))) {
        this.servers.updateUnderlyingObject(
          serverId,
          "channelIds",
          new ReactiveSet(list),
        );
      }
    }
  }

  /**
   * Take in the channel list of a server object. Call it wherever one was
   * stored or changed. Rows cached for a channel that a Protected server
   * turns out to list are dropped.
   * @internal
   * @param serverId Server id
   * @param list The object's list; by default the one now held
   */
  noteServerChannels(serverId: string, list?: Iterable<string>): void {
    const fresh = untrack(() =>
      batch(() => {
        const ids =
          list ?? this.servers.getUnderlyingObject(serverId).channelIds ?? [];
        let added = false;
        for (const id of ids) {
          const servers = this.#listedIn.get(id) ?? [];
          if (typeof id !== "string" || servers.includes(serverId)) continue;
          this.#listedIn.set(id, [...servers, serverId]);
          added = true;
        }
        return added && this.protectedServers.has(serverId);
      }),
    );
    if (fresh) this.#dropPlainRows();
  }

  /**
   * Whether readable text of this channel's rows is kept out of the client:
   * the channel is protected or pinned, or it is in a Protected server. The
   * one predicate for storing, showing and announcing rows.
   * @param channelId Channel id
   */
  stripsPlainRows(channelId: string): boolean {
    return (
      this.isProtectedChannel(channelId) || this.isInPinnedServer(channelId)
    );
  }

  /**
   * Whether a row is not taken at all: it isn't encrypted and its channel
   * is in a Protected server. Left alone are the rows the E2EE adapter made
   * on this device and the ones a verified reveal covers.
   * @param row Row id, channel id and `encrypted` payload, if any
   */
  refusesPlainRow(row: {
    _id?: unknown;
    channel?: unknown;
    encrypted?: unknown;
  }): boolean {
    if (typeof row.channel !== "string" || carriesEncrypted(row)) return false;
    if (!this.isInPinnedServer(row.channel)) return false;
    if (typeof row._id !== "string") return true;
    if (this.e2ee?.isEncryptedMessage(row._id) === true) return false;
    return !this.protectedHistory.covers(row.channel, {
      id: row._id,
      encrypted: false,
    });
  }

  /**
   * Remove cached rows {@link Client.refusesPlainRow} would not take today
   * and announce them as deleted, so open lists drop them. For rows that
   * arrived before the server was known to be Protected. Calendar events and
   * scheduled messages of such a server go the same way.
   * @param only One channel's rows; every channel's by default
   */
  #dropPlainRows(only?: string): void {
    if (!this.protectedServers.any) return;

    batch(() => {
      for (const event of this.calendarEvents.toList()) {
        if (!this.calendarEvents.refuses(event)) continue;
        // Listeners read their list again, then the event goes
        this.emit("calendarEventUpdate", event);
        this.calendarEvents.delete(event.id);
      }

      for (const [id, { channel }] of [...this.scheduledMessages]) {
        if (!this.refusesPlainRow({ channel })) continue;
        this.scheduledMessages.delete(id);
        this.emit("scheduledMessageCancel", id, channel);
      }

      const gone = new Map<string, HydratedMessage[]>();
      for (const id of [...this.messages.keys()]) {
        const row = this.messages.getUnderlyingObject(id);
        const { channelId: channel, encrypted } = row;
        if (only !== undefined && channel !== only) continue;
        if (!this.refusesPlainRow({ _id: id, channel, encrypted })) continue;

        const rows = gone.get(channel);
        if (rows) rows.push(row);
        else gone.set(channel, [row]);
        this.messages.delete(id);
        this.protectedHistory.dropStash(id);
      }

      for (const [channelId, rows] of gone) {
        this.emit("messageDeleteBulk", rows, this.channels.get(channelId));
      }
    });
  }

  /**
   * Remember the server a held channel object names, and drop rows cached
   * for the channel that a Protected server doesn't take. Call it when a
   * channel object was stored or changed.
   * @internal
   * @param channelId Channel id
   */
  noteChannelServer(channelId: string): void {
    this.#freshChannels.add(channelId);
    const serverId = this.#heldServerOf(channelId);
    if (serverId) this.protectedServers.bindChannel(channelId, serverId);
    if (this.isInPinnedServer(channelId)) this.#dropPlainRows(channelId);
  }

  /**
   * Apply a server object's `protected_mode`. `true` lists the server on
   * this device for good, cached or not. Without it only the record of what
   * the server says changes; {@link Client.protectedServers} never does.
   * The caller must keep the field out of the changes it applies itself.
   * @param serverId Server id
   * @param value The object's `protected_mode` value (absent = `undefined`)
   * @param full Whether the object is a full server rather than a partial
   */
  applyServerProtectedMode(
    serverId: string,
    value: unknown,
    full: boolean,
  ): void {
    const on = value === true;
    if (on) this.protectedServers.add(serverId);
    if (!on && !full && value !== false) return;
    if (!this.servers.has(serverId)) return;
    if (this.servers.getUnderlyingObject(serverId).protectedMode !== on) {
      this.servers.updateUnderlyingObject(serverId, "protectedMode", on);
    }
  }

  /**
   * Whether this device refuses readable content for a server, such as a
   * calendar event: it holds the server as Protected. Reactive (Solid).
   *
   * While {@link ProtectedServerPins.gate} is `"checking"` writes are
   * refused in every server, which this does not say.
   * @param serverId Server id
   */
  serverRefusesPlaintext(serverId: string): boolean {
    return this.protectedServers.has(serverId);
  }

  /**
   * Why a plain write into a channel is refused by what this device
   * remembers, or `undefined` when it isn't: the channel is in a Protected
   * server, nothing at all is known about it while such a server is held,
   * or the list isn't read yet and it is not a private chat. One that claims
   * to be a private chat but was seen in a server waits too.
   * @param channelId Channel id
   * @returns `PROTECTED_SERVER_REASON`, `SERVER_CHECKING_REASON` or
   * `undefined`
   */
  plainWriteRefusal(channelId: string): string | undefined {
    if (this.isInPinnedServer(channelId)) return PROTECTED_SERVER_REASON;

    const pins = this.protectedServers;
    const type = this.channels.getUnderlyingObject(channelId).channelType;
    if (isPrivateChannelType(type) && !this.seenInServer(channelId)) {
      return undefined;
    }
    if (type === undefined && pins.any && !this.#serversOf(channelId).named) {
      return PROTECTED_SERVER_REASON;
    }
    return pins.gate === "checking" ? SERVER_CHECKING_REASON : undefined;
  }

  /**
   * The same for a write that names a server. Without a server id it is
   * refused while any server is held as Protected.
   * @param serverId Server id
   */
  plainServerWriteRefusal(serverId: string | undefined): string | undefined {
    const pins = this.protectedServers;
    if (serverId ? pins.has(serverId) : pins.any) {
      return PROTECTED_SERVER_REASON;
    }
    return pins.gate === "checking" ? SERVER_CHECKING_REASON : undefined;
  }

  /**
   * Check a plain write before its request: refused into a Protected
   * server, then handed to {@link plainWriteGuard} for a channel this
   * client holds. Throws an `EncryptedOnlyBlockedError` to refuse.
   * @internal
   * @param channel Channel, or the id of one that may not be held
   * @param kind What is about to be written
   */
  guardPlainWrite(channel: Channel | string, kind: GuardedWriteKind): void {
    const channelId = typeof channel === "string" ? channel : channel.id;
    const reason = this.plainWriteRefusal(channelId);
    if (reason) throw new EncryptedOnlyBlockedError(reason);

    const held =
      typeof channel === "string" ? this.channels.get(channel) : channel;
    if (held) this.plainWriteGuard?.(held, kind);
  }

  /**
   * The same for a write that names a server.
   * @internal
   * @param serverId Server id, if known
   * @param kind What is about to be written
   */
  guardPlainServerWrite(
    serverId: string | undefined,
    kind: ServerWriteKind,
  ): void {
    const reason = this.plainServerWriteRefusal(serverId);
    if (reason) throw new EncryptedOnlyBlockedError(reason);
    if (serverId) this.plainServerWriteGuard?.(serverId, kind);
  }

  /**
   * Whether the server has stripped `protected` from this channel in this
   * session: its last full object lacked `protected: true`, or a partial
   * carried an explicit `protected: false`, while this client holds it
   * protected. Cleared when a later object carries `true`; a partial
   * without the field (a rename) leaves it unchanged. Reactive (Solid);
   * not persisted, so a reload starts clear until the next Ready.
   * @param channelId Channel id
   */
  isProtectedFlagStripped(channelId: string): boolean {
    return this.#protectedFlagStripped.has(channelId);
  }

  /**
   * Apply a channel object's `protected` field one-way (plan D1). `true`
   * marks the cached channel protected, pins it and notifies the adapter.
   * A stripped flag (an explicit `false` in a partial, or a full object
   * without `true`) on a channel this client holds protected notifies the
   * adapter and changes nothing locally. An absent field in a partial
   * changes nothing. The caller must keep an explicit `false` out of the
   * changes it applies itself.
   *
   * Used by Ready, ChannelCreate and ChannelUpdate; call it with
   * `full = true` after a raw `GET /channels/:id` (plan D8).
   * @param channelId Channel id
   * @param value The object's `protected` value (absent = `undefined`)
   * @param full Whether the object is a full channel rather than a partial
   */
  applyProtectedFlag(channelId: string, value: unknown, full: boolean): void {
    if (value === true) {
      // Only server text channels can be protected; a flag on any other
      // cached type (a DM, a group) is ignored rather than pinned. A channel
      // this client already holds protected that now arrives as another
      // type was relabelled by the server: report it as a strip, and keep
      // the pin (W4e PB-1)
      const type = this.channels.getUnderlyingObject(channelId).channelType;
      if (type !== undefined && type !== "TextChannel") {
        if (this.isProtectedChannel(channelId)) {
          this.#protectedFlagStripped.add(channelId);
          this.#notifyProtected("onProtectedFlagStripped", channelId);
        }
        return;
      }

      const wasProtected = this.isProtectedChannel(channelId);
      if (
        this.channels.has(channelId) &&
        this.channels.getUnderlyingObject(channelId).protected !== true
      ) {
        this.channels.updateUnderlyingObject(channelId, "protected", true);
      }

      this.protectedPins.add(channelId);
      this.#protectedFlagStripped.delete(channelId);
      // Rows cached while the channel was ordinary lose their server text
      // now, exactly like rows fetched from here on
      if (!wasProtected) this.#reconcilePreProtectRows(channelId);
      this.#notifyProtected("onChannelProtected", channelId);
      return;
    }

    const stripped = full || value === false;
    if (stripped && this.isProtectedChannel(channelId)) {
      this.#protectedFlagStripped.add(channelId);
      this.#notifyProtected("onProtectedFlagStripped", channelId);
    }
  }

  /**
   * Reveal the pre-protect rows of a protected channel (S4, design 9.5 arm
   * 3): rows without `encrypted`, with an id at or below `boundary` and a
   * ULID time at or before `timeLimit`, are stored with their server fields
   * from now on, and the ones already cached stripped get theirs back.
   *
   * ONLY the E2EE bridge calls this, with values read from native verified
   * state; never call it with anything a server sent. It lasts for this
   * client object only. A second call with another boundary, or an invalid
   * reveal, is a conflict: the reveal is removed, every plaintext row of
   * the channel is stripped again and the channel takes no reveal for the
   * rest of the session.
   * @param channelId Channel id
   * @param reveal Boundary and time limit from native verified state
   */
  revealPreProtectRows(channelId: string, reveal: PreProtectReveal): void {
    this.protectedHistory.setReveal(channelId, reveal);
    this.#reconcilePreProtectRows(channelId);
  }

  /**
   * Withdraw a channel's reveal without closing the channel for the
   * session: the reveal is removed and the cached rows it covered lose
   * their server fields again (the same strip every other plaintext row of
   * a protected channel gets), and rows fetched from now on are stored
   * stripped. Unlike a conflict or `purgePreProtectRows` nothing latches
   * and no row is removed, so a later `revealPreProtectRows` from verified
   * state reveals again. For the E2EE bridge, when it stops vouching for
   * the channel (a dispose).
   * @param channelId Channel id
   */
  clearPreProtectReveal(channelId: string): void {
    this.protectedHistory.clearReveal(channelId);
    this.#reconcilePreProtectRows(channelId);
  }

  /**
   * Withdraw every reveal this client holds; see
   * {@link Client.clearPreProtectReveal}.
   */
  clearAllPreProtectReveals(): void {
    const channelIds = this.protectedHistory.revealedChannels();
    // Every reveal goes before any row is touched, and each channel is
    // reconciled on its own: a failure in one never leaves another
    // channel's reveal standing
    for (const channelId of channelIds) {
      this.protectedHistory.clearReveal(channelId);
    }

    batch(() => {
      for (const channelId of channelIds) {
        try {
          this.#reconcilePreProtectRows(channelId);
        } catch {
          console.error("[protected] reveal clear failed", { channelId });
        }
      }
    });
  }

  /**
   * Take the server-controlled fields off the row a send answered with
   * (message, poll, sheet, forward, forum post) when it names a protected
   * or pinned channel, before it is stored. Such a response is a live row:
   * it is never revealed and never stashed, whatever its id says (S4,
   * R-W4-17, R-W4-38). Nothing is refused; a row of any other channel is
   * left as it is.
   * @internal
   * @param message Wire message from a send response; changed in place
   */
  stripLiveProtectedRow(message: unknown): void {
    if (typeof message !== "object" || message === null) return;
    stripLiveProtectedRow(this, message as never);
  }

  /**
   * Remove the cached plaintext rows of a channel after a wipe of its
   * pre-protect history (design 9.5 "Wipe purge"): every cached row of the
   * channel that carries no `encrypted` and is not a local end-to-end
   * encrypted row, with an id at or below `boundary` (every such row when
   * `null`). Encrypted rows stay. The channel is marked wiped, so no row of
   * it is revealed again this session and what is left is stripped.
   * @param channelId Channel id
   * @param boundary Highest id to remove, or `null` for every plaintext row
   * @returns Ids of the removed rows
   */
  purgePreProtectRows(channelId: string, boundary: string | null): string[] {
    const removed: string[] = [];

    batch(() => {
      for (const id of [...this.messages.keys()]) {
        const row = this.messages.getUnderlyingObject(id);
        if (row.channelId !== channelId) continue;
        if (row.encrypted !== undefined) continue;
        if (this.e2ee?.isEncryptedMessage(id) === true) continue;
        if (boundary !== null && !(id <= boundary)) continue;

        this.messages.delete(id);
        removed.push(id);
      }

      this.protectedHistory.markWiped(channelId);
      this.#reconcilePreProtectRows(channelId);
    });

    return removed;
  }

  /**
   * Bring every cached plaintext row of a protected or pinned channel in
   * line with its reveal: a row the reveal covers gets its stashed fields
   * back; any other row is stripped, and what it held is stashed while the
   * channel can still take a reveal. Rows that carry `encrypted` and local
   * end-to-end encrypted rows are never touched. Does nothing for a channel
   * that is not protected on this client.
   */
  #reconcilePreProtectRows(channelId: string): void {
    if (!this.isProtectedChannel(channelId)) return;
    const history = this.protectedHistory;

    batch(() => {
      const cached = new Set<string>();

      for (const id of [...this.messages.keys()]) {
        const row = this.messages.getUnderlyingObject(id);
        if (row.channelId !== channelId) continue;
        cached.add(id);
        if (row.encrypted !== undefined) continue;
        if (this.e2ee?.isEncryptedMessage(id) === true) continue;

        if (history.covers(channelId, { id, encrypted: false })) {
          const stash = history.takeStash(id);
          if (stash && stash.channelId === channelId) {
            this.messages.updateUnderlyingObject(
              id,
              stash.fields as Partial<HydratedMessage>,
            );
          }
          continue;
        }

        // Already stripped at hydration: its fields are in the stash. Only
        // an entry of this channel says so; one left under another channel
        // by the same id says nothing about this row, which is stripped
        if (history.hasStashFor(channelId, id)) continue;

        const strip: Record<string, unknown> = {};
        const source = row as Record<string, unknown>;
        for (const key of PROTECTED_STRIPPED_KEYS) {
          if (source[key] === undefined) continue;
          history.stashField(channelId, id, key, source[key]);
          strip[key] = undefined;
        }

        if (row.flags != null) {
          const flags = stripProtectedFlags(row.flags);
          if (flags !== row.flags) {
            history.stashField(channelId, id, "flags", row.flags);
            strip.flags = flags;
          }
        }

        if (Object.keys(strip).length) {
          this.messages.updateUnderlyingObject(
            id,
            strip as Partial<HydratedMessage>,
          );
        }
      }

      // A stash entry whose row left the cache restores nothing
      for (const id of history.stashedIds(channelId)) {
        if (!cached.has(id)) history.dropStash(id);
      }
    });
  }

  /**
   * Apply a channel object's `e2ee_only` field one-way: a literal `true`
   * marks a cached group encrypted-only. Anything else (absent, `false`)
   * changes nothing, so the mark is never lowered. The caller must keep
   * the field out of the changes it applies itself.
   *
   * Used by Ready, ChannelCreate, ChannelUpdate and `channels.fetch`.
   * @param channelId Channel id
   * @param value The object's `e2ee_only` value (absent = `undefined`)
   */
  applyE2eeOnlyFlag(channelId: string, value: unknown): void {
    if (value !== true || !this.channels.has(channelId)) return;
    const channel = this.channels.getUnderlyingObject(channelId);
    if (channel.channelType !== "Group" || channel.e2eeOnly === true) return;
    this.channels.updateUnderlyingObject(channelId, "e2eeOnly", true);
  }

  /**
   * Call an optional protected-channel adapter hook, never letting a
   * throwing adapter break event handling.
   */
  #notifyProtected(
    hook: "onChannelProtected" | "onProtectedFlagStripped",
    channelId: string,
  ): void {
    try {
      this.e2ee?.[hook]?.(channelId);
    } catch {
      console.error("[protected] adapter hook failed", { hook, channelId });
    }
  }

  /**
   * Send every acknowledgement still waiting on its debounce, in a way that
   * survives the page going away. See {@link Channel.flushAck}.
   */
  flushAcks(): void {
    for (const channel of this.channels.values()) {
      channel.flushAck();
    }
  }

  /**
   * Current session id
   */
  get sessionId(): string | undefined {
    return typeof this.#session === "string" ? undefined : this.#session?._id;
  }

  /**
   * Get authentication header
   */
  get authenticationHeader(): [string, string] {
    return typeof this.#session === "string"
      ? ["X-Bot-Token", this.#session]
      : ["X-Session-Token", this.#session?.token as string];
  }

  /**
   * Connect to Revolt
   */
  connect(): void {
    clearTimeout(this.#reconnectTimeout);
    this.events.disconnect();
    this.#setReady(false);
    this.events.connect(
      this.configuration?.ws ?? "wss://stoat.chat/events",
      typeof this.#session === "string" ? this.#session : this.#session!.token,
    );
  }

  /**
   * Fetches the configuration of the server if it has not been already fetched.
   */
  async #fetchConfiguration(): Promise<void> {
    if (!this.configuration) {
      this.configuration = await this.api.get("/");
      this.#setConfigured(true);
    }
  }

  /**
   * Whether the server takes and enforces a disappearing timer on 1:1
   * direct messages (`features.ephemeral_dm`). Only `true` counts: an older
   * server, a missing configuration or any other value is `false`, so the
   * timer is never offered where nothing would delete the message.
   * @returns Whether `ephemeral` may be sent on a direct message
   */
  ephemeralDmSupported(): boolean {
    return this.configuration?.features?.ephemeral_dm === true;
  }

  /**
   * Update API object to use authentication.
   */
  #updateHeaders(): void {
    (this.api as API) = new API({
      baseURL: this.options.baseURL,
      authentication: {
        revolt: this.#session,
      },
    });
  }

  /**
   * Log in with auth data, creating a new session in the process.
   * @param details Login data object
   * @returns An on-boarding function if on-boarding is required, undefined otherwise
   */
  async login(details: DataLogin): Promise<void> {
    await this.#fetchConfiguration();
    const data = await this.api.post("/auth/session/login", details);
    if (!this.#adoptLoginSession(data)) {
      throw "MFA not implemented!";
    }
  }

  /**
   * Keep the session of a successful login reply, for password and passkey
   * sign-in alike.
   * @param data Login reply
   * @returns Whether the reply was a session
   */
  #adoptLoginSession(
    data:
      | { result: "Success"; _id: string; token: string; user_id: string }
      | { result: "MFA" | "Disabled" },
  ): boolean {
    if (data.result === "Success") {
      this.#session = data;
      // TODO: return await this.connect();
      return true;
    }

    return false;
  }

  /**
   * Start a passkey sign-in. Needs no session. Run the ceremony with the
   * returned options, then give its result to {@link passkeyLoginFinish}.
   *
   * Rejects with the parsed API error body.
   * @returns Challenge id and WebAuthn request options (JSON form)
   */
  async passkeyLoginStart(): Promise<PasskeyChallenge> {
    return (await this.#apiReq(
      "POST",
      "/auth/passkey/login/start",
    )) as PasskeyChallenge;
  }

  /**
   * Finish a passkey sign-in, creating a new session in the process.
   *
   * A session reply is kept exactly as {@link login} keeps one, and is also
   * returned. A disabled account is returned, not thrown, and no session is
   * kept. There is never an MFA step: any other reply throws.
   *
   * Rejects with the parsed API error body, or with
   * {@link SessionAlreadyPresentError} when this client already holds a
   * session (that one is kept).
   * @param challengeId Challenge id from {@link passkeyLoginStart}
   * @param credential Result of the ceremony (JSON form), sent as given
   * @param friendlyName Friendly name used for the session
   * @returns The new session, or the disabled account
   */
  async passkeyLoginFinish(
    challengeId: string,
    credential: PasskeyCredentialJSON,
    friendlyName?: string,
  ): Promise<PasskeyLoginResponse> {
    return this.#passkeySessionReq("/auth/passkey/login/finish", {
      challenge_id: challengeId,
      credential,
      friendly_name: friendlyName,
    });
  }

  /**
   * Send the last step of a passkey flow that ends signed in (sign-in,
   * sign-up, recovery) and keep the session of its reply.
   *
   * Never replaces a session this client already holds: with one, nothing
   * is sent; with one that arrived while the request ran, the reply is
   * dropped. Both reject with {@link SessionAlreadyPresentError}.
   * @param path Route
   * @param body Request body
   * @returns The new session, or the disabled account
   */
  async #passkeySessionReq(
    path: string,
    body: Record<string, unknown>,
  ): Promise<PasskeyLoginResponse> {
    await this.#fetchConfiguration();

    // Before sending, so no session is made on the server for nothing
    if (this.#session !== undefined) {
      throw new SessionAlreadyPresentError();
    }

    const data = (await this.#apiReq(
      "POST",
      path,
      body,
    )) as PasskeyLoginResponse | null;

    if (
      data?.result === "Success" &&
      typeof data.token === "string" &&
      typeof data._id === "string" &&
      typeof data.user_id === "string"
    ) {
      // Another login was stored while this request ran: it stands
      if (this.#session !== undefined) {
        throw new SessionAlreadyPresentError();
      }

      this.#adoptLoginSession(data);
      return data;
    }

    if (data?.result === "Disabled" && typeof data.user_id === "string") {
      return data;
    }

    throw new Error(`Unexpected reply from ${path}`);
  }

  /**
   * Start creating an account with a passkey. Needs no session.
   *
   * The server checks everything the account will need (username, invite,
   * referral code, email, captcha) and holds it as a pending sign-up for 15
   * minutes. Nothing else about the account can be changed after this call.
   *
   * With an email, the answer has `email_code_required: true`: a code was
   * mailed, and {@link passkeySignupCode} has to confirm it before
   * {@link passkeySignupOptions} works. The answer is the same when the
   * address already has an account (that mailbox gets a notice, not a code)
   * and when the address is over its mail allowance (nothing is mailed at
   * all): the call looks like a success either way, and no code will ever
   * confirm that sign-up. Say "if you did not get a code, try again later"
   * rather than promising one.
   *
   * Without an email, `no_email_ack` must be true and the answer has
   * `email_code_required: false`: go straight to {@link passkeySignupOptions}.
   * Rejects with `InvalidOperation` when an email is required after all
   * (`signup_without_email` is off, the server's allowance of such sign-ups
   * is used up for now, or the acknowledgement is missing).
   *
   * Rejects with the parsed API error body: `FeatureDisabled` (passkeys or
   * passkey sign-up off), `UsernameTaken`, `MissingInvite`, `InvalidInvite`,
   * `FailedValidation`, a captcha error, among others.
   * @param data Sign-up details
   * @returns Pending sign-up id and whether an emailed code is needed
   */
  async passkeySignupStart(
    data: DataPasskeySignupStart,
  ): Promise<ResponsePasskeySignupStart> {
    return (await this.#apiReq("POST", "/auth/passkey/signup/start", {
      username: data.username,
      email: data.email,
      no_email_ack: data.no_email_ack,
      invite: data.invite,
      referral_code: data.referral_code,
      invite_code: data.invite_code,
      captcha: data.captcha,
    })) as ResponsePasskeySignupStart;
  }

  /**
   * Confirm the email of a pending sign-up with the code that was mailed.
   * Only for a sign-up that gave an email.
   *
   * A wrong code, a used one, and a sign-up that is unknown or has run out
   * all reject with `InvalidCredentials`; they cannot be told apart. The
   * fifth wrong code ends the sign-up: start again.
   * @param signupId Pending sign-up id from {@link passkeySignupStart}
   * @param code The code from the email (8 digits)
   */
  async passkeySignupCode(signupId: string, code: string): Promise<void> {
    await this.#apiReq("POST", "/auth/passkey/signup/code", {
      signup_id: signupId,
      code,
    });
  }

  /**
   * Mail a new code for a pending sign-up; the one sent before stops
   * working.
   *
   * Resolves (204) whether or not anything was mailed: a second request
   * inside a minute sends nothing, and neither does one for a sign-up that
   * is unknown or has expired. An expired sign-up only shows at
   * {@link passkeySignupCode} (`InvalidCredentials`), so never treat this
   * call resolving as proof a mail went out.
   * @param signupId Pending sign-up id from {@link passkeySignupStart}
   */
  async passkeySignupResend(signupId: string): Promise<void> {
    await this.#apiReq("POST", "/auth/passkey/signup/resend", {
      signup_id: signupId,
    });
  }

  /**
   * Get the options to create the passkey of a pending sign-up. Run the
   * ceremony with them, then give its result to {@link passkeySignupFinish}.
   *
   * Rejects with `InvalidCredentials` for a sign-up that is unknown, has
   * run out, or gave an email that is not confirmed yet; with
   * `InvalidOperation` when a sign-up with no email cannot go ahead any
   * more (an email is required).
   * @param signupId Pending sign-up id from {@link passkeySignupStart}
   * @returns Challenge id and WebAuthn creation options (JSON form)
   */
  async passkeySignupOptions(signupId: string): Promise<PasskeyChallenge> {
    return (await this.#apiReq("POST", "/auth/passkey/signup/options", {
      signup_id: signupId,
    })) as PasskeyChallenge;
  }

  /**
   * Finish a passkey sign-up: create the account and sign in, creating a
   * new session in the process. The session is kept exactly as
   * {@link login} keeps one, and is also returned.
   *
   * The server reads only what is passed here; which sign-up this is comes
   * from the challenge. Every check from the start step runs again, so this
   * can still reject with `UsernameTaken`, `InvalidInvite`,
   * `InvalidOperation` (no email, and the allowance ran out meanwhile) or
   * `InvalidCredentials` (the email was claimed meanwhile, or the ceremony
   * failed). A failed ceremony leaves the sign-up for another
   * {@link passkeySignupOptions}; any refusal after it spends the sign-up,
   * and the person starts again.
   *
   * Rejects with {@link SessionAlreadyPresentError} when this client already
   * holds a session (that one is kept).
   * @param challengeId Challenge id from {@link passkeySignupOptions}
   * @param credential Result of the ceremony (JSON form), sent as given
   * @param friendlyName Friendly name used for the session
   * @returns The new session
   */
  async passkeySignupFinish(
    challengeId: string,
    credential: PasskeyCredentialJSON,
    friendlyName?: string,
  ): Promise<PasskeyLoginResponse> {
    return this.#passkeySessionReq("/auth/passkey/signup/finish", {
      challenge_id: challengeId,
      credential,
      friendly_name: friendlyName,
    });
  }

  /**
   * Ask for a link to replace a lost passkey. Needs no session.
   *
   * Always resolves (204), at once: whether the address has an account and
   * whether a link was mailed is never told. A link goes only to an account
   * with a confirmed email and at least one passkey, at most once in ten
   * minutes, and works for 30 minutes. An account with no email cannot
   * recover this way.
   *
   * Rejects with `FeatureDisabled` unless both passkeys and passkey sign-up
   * are on (`features.passkeys.available` and `.signup`).
   * @param email Email of the account
   */
  async passkeyRecoverSend(email: string): Promise<void> {
    await this.#apiReq("POST", "/auth/passkey/recover/send", { email });
  }

  /**
   * Open a recovery link: get the options for creating the new passkey, and
   * whether the finish step also needs a second factor. Needs no session.
   * The link stays good, and this can be called again for a new challenge.
   *
   * Rejects with `InvalidToken` for a link that is malformed, unknown,
   * expired or used, or whose account can no longer recover; with
   * `FeatureDisabled` unless both passkeys and passkey sign-up are on.
   * @param token The token from the recovery link
   * @returns Challenge id, WebAuthn creation options (JSON form) and
   * whether a second factor is needed
   */
  async passkeyRecoverStart(
    token: string,
  ): Promise<ResponsePasskeyRecoverStart> {
    return (await this.#apiReq("POST", "/auth/passkey/recover/start", {
      token,
    })) as ResponsePasskeyRecoverStart;
  }

  /**
   * Finish a recovery: store the new passkey and sign in, creating a new
   * session in the process. The session is kept exactly as {@link login}
   * keeps one, and is also returned. A disabled account is returned, not
   * thrown, and no session is kept.
   *
   * Recovery REMOVES EVERY OTHER PASSKEY AND EVERY SESSION of the account;
   * say so before the person goes ahead. The link works once.
   *
   * When {@link passkeyRecoverStart} answered `second_factor_required`,
   * give an authenticator code or an MFA recovery code. A wrong code
   * rejects with `InvalidCredentials`, counts against the account's
   * lockout, and costs the challenge: call {@link passkeyRecoverStart}
   * again (the link stays good), run a new ceremony, and send the new
   * result with the new code. A missing code, or both codes, also rejects
   * with `InvalidCredentials` but spends nothing. `LockedOut` means the
   * account is locked for now.
   *
   * Rejects with `InvalidToken` for a bad, expired or used link; with
   * `FeatureDisabled` unless both passkeys and passkey sign-up are on; with
   * {@link SessionAlreadyPresentError} when this client already holds a
   * session (that one is kept).
   * @param token The token from the recovery link
   * @param challengeId Challenge id from {@link passkeyRecoverStart}
   * @param credential Result of the ceremony (JSON form), sent as given
   * @param secondFactor Authenticator code or MFA recovery code
   * @returns The new session, or the disabled account
   */
  async passkeyRecoverFinish(
    token: string,
    challengeId: string,
    credential: PasskeyCredentialJSON,
    secondFactor?: PasskeyRecoverSecondFactor,
  ): Promise<PasskeyLoginResponse> {
    return this.#passkeySessionReq("/auth/passkey/recover/finish", {
      token,
      challenge_id: challengeId,
      credential,
      totp_code: secondFactor?.totp_code,
      recovery_code: secondFactor?.recovery_code,
    });
  }

  /**
   * Use an existing session
   */
  useExistingSession(session: Session): void {
    this.#session = session;
    this.#updateHeaders();
  }

  /**
   * Log in as a bot
   * @param token Bot token
   */
  async loginBot(token: string): Promise<void> {
    await this.#fetchConfiguration();
    this.#session = token;
    this.#updateHeaders();
    this.connect();
  }

  /**
   * Log out of current session
   *
   * This function prepares the client for disposal by removing all event listeners and killing the events socket.
   */
  async logout(): Promise<void> {
    // Nothing about message status goes out with a session being ended,
    // whether or not the logout request succeeds
    this.stopMessageStatus();

    await this.api.post("/auth/session/logout");
    this.events.removeAllListeners();
    this.removeAllListeners();
    this.events.disconnect();
  }

  /**
   * Prepare a markdown-based message to be displayed to the user as plain text.
   * @param source Source markdown text
   * @returns Modified plain text
   */
  markdownToText(source: string): string {
    return source
      .replace(RE_MENTIONS, (sub: string, id: string) => {
        const user = this.users.get(id as string);

        if (user) {
          return `@${user.username}`;
        }

        return sub;
      })
      .replace(RE_CHANNELS, (sub: string, id: string) => {
        const channel = this.channels.get(id as string);

        if (channel) {
          return `#${channel.displayName}`;
        }

        return sub;
      })
      .replace(RE_CUSTOM_EMOJI, (sub: string, id: string) => {
        const emoji = this.emojis.get(id as string);

        if (emoji) {
          return `:${emoji.name}:`;
        }

        return sub;
      })
      .replace(RE_SPOILER, "<spoiler>");
  }

  /**
   * Prepare a markdown-based message to be displayed to the user as plain text. This method will fetch each user or channel if they are missing. Useful for serviceworkers.
   * @param source Source markdown text
   * @returns Modified plain text
   */
  async markdownToTextFetch(source: string): Promise<string> {
    // Get all user matches, create a map to dedupe
    const userMatches = Object.fromEntries(
      Array.from(source.matchAll(RE_MENTIONS), (match) => {
        return [match[0], match[1]];
      }),
    );

    // Get all channel matches, create a map to dedupe
    const channelMatches = Object.fromEntries(
      Array.from(source.matchAll(RE_CHANNELS), (match) => {
        return [match[0], match[1]];
      }),
    );

    // Get all custom emoji matches, create a map to dedupe
    const customEmojiMatches = Object.fromEntries(
      Array.from(source.matchAll(RE_CUSTOM_EMOJI), (match) => {
        return [match[0], match[1]];
      }),
    );

    // Send requests to replace user ids
    const userReplacementPromises = Object.keys(userMatches).map(
      async (key) => {
        const substr = userMatches[key];
        if (substr) {
          try {
            const user = await this.users.fetch(substr);
            if (user) {
              return [key, `@${user.username}`];
            }
          } catch {
            // If the fetch fails, just show the match as a default
            return [key, key];
          }
        }

        return [key, key];
      },
    );

    // Send requests to replace channel ids
    const channelReplacementPromises = Object.keys(channelMatches).map(
      async (key) => {
        const substr = channelMatches[key];
        if (substr) {
          try {
            const channel = await this.channels.fetch(substr);
            if (channel) {
              return [key, `#${channel.displayName}`];
            }
          } catch {
            // If the fetch fails, just show the match as a default
            return [key, key];
          }
        }

        return [key, key];
      },
    );

    // Send requests to replace custom emojis
    const customEmojiReplacementPromises = Object.keys(customEmojiMatches).map(
      async (key) => {
        const substr = customEmojiMatches[key];
        if (substr) {
          try {
            const emoji = await this.emojis.fetch(substr);
            if (emoji) {
              return [key, `:${emoji.name}:`];
            }
          } catch {
            // If the fetch fails, just show the match as a default
            return [key, key];
          }
        }

        return [key, key];
      },
    );

    // Await for all promises to get the strings to replace with.
    const replacements = await Promise.all([
      ...userReplacementPromises,
      ...channelReplacementPromises,
      ...customEmojiReplacementPromises,
    ]);

    const replacementsMap = Object.fromEntries(replacements);

    return source
      .replace(RE_MENTIONS, (match) => replacementsMap[match])
      .replace(RE_CHANNELS, (match) => replacementsMap[match])
      .replace(RE_CUSTOM_EMOJI, (match) => replacementsMap[match])
      .replace(RE_SPOILER, "<spoiler>");
  }

  /**
   * Proxy a file through January.
   * @param url URL to proxy
   * @returns Proxied media URL
   */
  proxyFile(url: string): string | undefined {
    if (this.configuration?.features.january.enabled) {
      return `${this.configuration.features.january.url}/proxy?url=${encodeURIComponent(
        url,
      )}`;
    } else {
      return url;
    }
  }

  /**
   * Upload a file
   * @param tag Tag
   * @param file File
   * @param uploadUrl Media server upload route
   * @param target Where the file is meant to go: the channel of a message
   *   attachment, or `{ serverId }` for a picture of a server's calendar
   *   event. The plain-write guards run first and nothing is uploaded if
   *   they throw. An `attachments` upload that names neither may be for any
   *   server, so it is refused while this device holds a Protected one.
   *   Avatars, icons and banners need none.
   */
  async uploadFile(
    tag: string,
    file: File,
    uploadUrl?: string,
    target?: Channel | { serverId: string },
  ): Promise<string> {
    if (target && "id" in target) this.guardPlainWrite(target, "upload");
    else if (target || tag === "attachments") {
      this.guardPlainServerWrite(target?.serverId, "calendar");
    }

    const body = new FormData();
    body.append("file", file);

    const [key, value] = this.authenticationHeader;
    const res = await fetch(
      `${uploadUrl ?? this.configuration?.features.autumn.url}/${tag}`,
      {
        method: "POST",
        body,
        headers: {
          [key]: value,
        },
      },
    );

    // A rejection (FileTooLarge, FileTypeNotAllowed, ...) arrives as a JSON
    // error body, which parses just as happily as a success — so without
    // this check the caller received `id: undefined`, JSON.stringify dropped
    // the key from the edit payload, and the save "succeeded" while changing
    // nothing. Throw the API error object so callers surface it.
    if (!res.ok) {
      throw await res.json().catch(() => ({ type: "InternalError" }));
    }

    const data: { id: string } = await res.json();
    return data.id;
  }

  setSlowmode(channelId: string, data: UserSlowmodes): void {
    const existing = this.#slowmodeTimers.get(channelId);
    if (existing) clearTimeout(existing);

    this.userSlowmodes.set(channelId, { ...data, receivedAt: Date.now() });

    const timer = setTimeout(() => {
      this.userSlowmodes.delete(channelId);
      this.#slowmodeTimers.delete(channelId);
      this.emit("userSlowmodes");
    }, data.retry_after * 1000);

    this.#slowmodeTimers.set(channelId, timer);
  }

  /**
   * In-flight/settled soft-reserve catalog fetch — static game data,
   * cached for the client's lifetime (promises so concurrent callers
   * share one request; cleared on rejection so a retry can succeed).
   */
  #softresCatalog?: Promise<SoftResCatalogResponse>;

  /** Per-raid loot-table cache, same policy as {@link #softresCatalog}. */
  #softresRaidItems = new Map<string, Promise<SoftResRaidItemsResponse>>();

  /**
   * Fetch the soft-reserve catalog: editions and their raids, for the
   * sheet-create picker. Static game data — cached after the first call.
   */
  fetchSoftResCatalog(): Promise<SoftResCatalogResponse> {
    if (!this.#softresCatalog) {
      this.#softresCatalog = (
        this.#apiReq(
          "GET",
          "/softres/catalog",
        ) as Promise<SoftResCatalogResponse>
      ).catch((error) => {
        this.#softresCatalog = undefined;
        throw error;
      });
    }
    return this.#softresCatalog;
  }

  /**
   * Fetch one raid's reservable loot table for the item picker. Static
   * game data — cached per raid after the first call.
   */
  fetchSoftResRaidItems(raidId: string): Promise<SoftResRaidItemsResponse> {
    let pending = this.#softresRaidItems.get(raidId);
    if (!pending) {
      pending = (
        this.#apiReq(
          "GET",
          `/softres/catalog/${raidId}`,
        ) as Promise<SoftResRaidItemsResponse>
      ).catch((error) => {
        this.#softresRaidItems.delete(raidId);
        throw error;
      });
      this.#softresRaidItems.set(raidId, pending);
    }
    return pending;
  }

  /**
   * Fetch the soft-reserve sheet linked to a calendar event, if any.
   * Resolves to `null` when the event has no sheet (or its channel is not
   * visible to this user — both are 404 server-side, no oracle). When the
   * carrying message is cached, the state is also stamped onto it.
   */
  async fetchEventSoftRes(eventId: string): Promise<SoftResData | null> {
    let data: SoftResData;
    try {
      data = (await this.#apiReq(
        "GET",
        `/events/event/${eventId}/softres`,
      )) as SoftResData;
    } catch (error) {
      if ((error as { type?: string })?.type === "NotFound") return null;
      throw error;
    }

    this.messages.get(data.message_id)?.applySoftresState(data);
    return data;
  }

  /**
   * Start a "Import from Discord" job from a pasted guild-template link or
   * bare template code. The server parses it; anything unparseable comes back
   * as an `InvalidOperation` error.
   *
   * Rejects with the **parsed API error body** (see {@link Client.#apiReq}) —
   * notably `ImportAlreadyInProgress` (one job per user at a time),
   * `TooManyServers` (server quota) and `OperationFailed` (feature disabled).
   * @param template Pasted link or code
   * @returns The new job's id
   */
  async importDiscordTemplate(template: string): Promise<{ job_id: string }> {
    return (await this.#apiReq("POST", "/import/discord/template", {
      template,
    })) as { job_id: string };
  }

  /**
   * Start the optional sticker-import step from a **Completed** template
   * import job. Requires the instance's importer bot to have been added to
   * the source guild first (the modal walks the user through it); until it
   * has, the job fails with an actionable message.
   *
   * No body: the guild id, target server and ownership are all resolved
   * server-side from the owner-scoped parent job.
   *
   * Rejects with the parsed API error body — notably
   * `ImportAlreadyInProgress` (one job per user), `InvalidOperation` (parent
   * not Completed / predates sticker support) and `OperationFailed` (bot
   * upgrade not configured).
   * @param jobId The Completed TEMPLATE job to import stickers for
   * @returns The NEW sticker job to follow
   */
  async importDiscordStickers(jobId: string): Promise<DiscordImportJobData> {
    return (await this.#apiReq(
      "POST",
      `/import/discord/jobs/${jobId}/stickers`,
    )) as DiscordImportJobData;
  }

  /**
   * Fetch one import job by id. Owner-scoped — 404 for anyone else.
   *
   * The reconnect-safe fallback for missed `discordImport*` events; poll this
   * while a job runs and stop the moment its status is terminal.
   * @param id Job id
   */
  async fetchDiscordImportJob(id: string): Promise<DiscordImportJobData> {
    return (await this.#apiReq(
      "GET",
      `/import/discord/jobs/${id}`,
    )) as DiscordImportJobData;
  }

  /**
   * Fetch the caller's `Queued`/`Running` import job, if any.
   *
   * Resolves to `null` when nothing is in flight — including when a job has
   * already finished, so a client that needs to recover a *completed* job's
   * invite must remember its id and use {@link fetchDiscordImportJob}.
   */
  async fetchActiveDiscordImportJob(): Promise<DiscordImportJobData | null> {
    return (await this.#apiReq(
      "GET",
      "/import/discord/active",
    )) as DiscordImportJobData | null;
  }

  /**
   * Fetch today's verification code for importing from another platform,
   * which lets the importer confirm the user controls the source server.
   *
   * Rejects with the parsed API error body — a 404 when the source is
   * unknown or not live on this instance.
   * @param source Platform to import from
   * @returns Today's code
   */
  async fetchImportChallenge(source: ImportSource): Promise<{ code: string }> {
    return (await this.#apiReq("GET", `/import/${source}/challenge`)) as {
      code: string;
    };
  }

  /**
   * Start a server import from another platform. Same response as
   * {@link importDiscordTemplate}: follow the job with
   * {@link fetchDiscordImportJob} and the `discordImport*` events.
   *
   * Rejects with the parsed API error body — notably
   * `ImportAlreadyInProgress`, `TooManyServers`, `ImportSourceNotFound`,
   * `ImportVerificationMissing`, `ImportBotNotInServer`,
   * `ImportUpstreamUnavailable` and `ImportSourceUnavailable`.
   * @param source Platform to import from
   * @param sourceString Pasted link or id of the source server
   * @returns The new job's id
   */
  async importServer(
    source: ImportSource,
    sourceString: string,
  ): Promise<{ job_id: string }> {
    return (await this.#apiReq("POST", `/import/${source}/server`, {
      source: sourceString,
    })) as { job_id: string };
  }

  /**
   * Turn Encrypted-only chats on or off for this account.
   *
   * The server consumes the MFA ticket before it reads the body, so check
   * `configuration.features.e2ee.only` and the device state before asking
   * the user for one. Rejects with the parsed API error body.
   * @param enabled New value
   * @param ticket Valid MFA ticket token
   * @returns The value the server stored
   */
  async setEncryptedOnly(enabled: boolean, ticket: string): Promise<boolean> {
    const reply = (await this.#apiReq(
      "PUT",
      "/e2ee/only",
      { enabled },
      { "X-MFA-Ticket": ticket },
    )) as { e2ee_only?: unknown } | null;

    if (typeof reply?.e2ee_only !== "boolean") {
      throw new Error("Unexpected reply from /e2ee/only");
    }
    const value = reply.e2ee_only;
    if (this.user) {
      this.users.updateUnderlyingObject(this.user.id, "e2eeOnly", value);
    }
    return value;
  }

  /**
   * Fetch the direct messages this account is in that carry the server's
   * encrypted mark (`GET /e2ee/dm_marks`).
   *
   * The mark list is an input to the server's plain-write guard only: while
   * a direct message is marked, a plain write into it from a session that is
   * not bound to one of the author's devices is refused with
   * `EncryptionRequired` (side `dm`). The app's own encrypted state never
   * comes from this list, and a direct message missing from it never means
   * plain text is allowed.
   *
   * Any session may ask, one with no device included. Ask here before
   * asking the user for an MFA ticket for {@link clearEncryptedDmMark}:
   * while the mark is switched off on the node this rejects with
   * `FeatureDisabled` (`feature: "e2ee_dm_mark"`) without spending a ticket.
   * Rejects with the parsed API error body (`FeatureDisabled`, `IsBot`), or
   * with an `Error` when the reply is not `{ channels: string[] }`.
   * @returns Channel ids of the marked direct messages
   */
  async fetchEncryptedDmMarks(): Promise<string[]> {
    const reply = (await this.#apiReq("GET", "/e2ee/dm_marks")) as {
      channels?: unknown;
    } | null;

    const channels = reply?.channels;
    if (
      !Array.isArray(channels) ||
      !channels.every((id) => typeof id === "string")
    ) {
      throw new Error("Unexpected reply from /e2ee/dm_marks");
    }
    return channels as string[];
  }

  /**
   * Take the server's encrypted mark off a direct message this account is
   * in (`DELETE /e2ee/dm_marks/{channelId}`), so its plain-write guard stops
   * refusing plain writes there for the mark. Resolves whether or not the
   * direct message had a mark. Warning the user first is the app's job.
   *
   * Like {@link fetchEncryptedDmMarks}, this only feeds the server's guard:
   * clearing never changes the app's own encrypted state for the
   * conversation, and the app still decides for itself whether to send plain.
   *
   * The server consumes the MFA ticket before the route runs, so call
   * {@link fetchEncryptedDmMarks} first: it answers `FeatureDisabled` the
   * same way without a ticket. Rejects with the parsed API error body (the
   * HTTP status is not kept; branch on `type`):
   * - `FeatureDisabled` (`feature: "e2ee_dm_mark"`): the mark is switched
   *   off on this node
   * - `NotFound`: not a direct message of this account, a missing one
   *   included
   * - `EncryptionRequired` with `side`: `sender` (this account is
   *   Encrypted-only), `recipient` (the other account is), or `dm` (this
   *   session is not bound to one of the account's devices and the account
   *   still has one: clear it from the app)
   * - the ticket guard's refusal for a missing, expired or foreign ticket,
   *   and `IsBot`
   * @param channelId Direct message channel id
   * @param ticket Valid MFA ticket token
   */
  async clearEncryptedDmMark(channelId: string, ticket: string): Promise<void> {
    await this.#apiReq(
      "DELETE",
      `/e2ee/dm_marks/${encodeURIComponent(channelId)}`,
      undefined,
      { "X-MFA-Ticket": ticket },
    );
  }

  /**
   * Raw request against a route missing from stoat-api's tables.
   *
   * stoat-api's typed client silently drops the body of routes missing from
   * its generated tables (they arrive as `{}` and Rocket 422s), so these go
   * through `fetch` — the same pattern as `EventCollection.apiReq` and
   * `ChannelCollection.apiReq`.
   *
   * On a non-2xx this **throws the parsed JSON error body**, not an `Error`,
   * and the HTTP status is not preserved: callers branch on `error?.type`.
   */
  async #apiReq(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<unknown> {
    const api = this.api as unknown as {
      baseURL: string;
      auth: Record<string, string>;
    };

    const response = await fetch(api.baseURL + path, {
      method,
      headers: {
        ...api.auth,
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });

    if (!response.ok) {
      const text = await response.text();
      // Surface the typed error object when the body is JSON, else the raw text.
      let error: unknown = text;
      try {
        error = JSON.parse(text);
      } catch {
        /* keep the raw text */
      }
      throw error;
    }

    return response.status === 204 ? null : response.json();
  }
}
