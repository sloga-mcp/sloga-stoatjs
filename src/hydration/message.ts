import { ReactiveMap } from "@solid-primitives/map";
import { ReactiveSet } from "@solid-primitives/set";
import type { Embed, Interactions, Masquerade, Message } from "stoat-api";

import type { Client } from "../Client.js";
import type { CrosspostInfoData } from "../classes/ChannelFollow.js";
import { File } from "../classes/File.js";
import type {
  ForwardedSnapshotData,
  HydratedForwardedSnapshot,
} from "../classes/ForwardedMessage.js";
import type {
  ActionRowData,
  MessageInteractionData,
} from "../classes/Interaction.js";
import { MessageWebhook } from "../classes/Message.js";
import { MessageEmbed } from "../classes/MessageEmbed.js";
import type { PollDefinitionData, PollState } from "../classes/Poll.js";
import type {
  SoftResDefinitionData,
  SoftResState,
} from "../classes/SoftRes.js";
import { SystemMessage } from "../classes/SystemMessage.js";
import {
  type MessageEphemeralWire,
  parseEphemeralExpiresAt,
} from "../lib/ephemeral.js";
import type { Merge } from "../lib/merge.js";
import {
  type EncryptedPayload,
  PROTECTED_STRIPPED_FIELDS,
  type ProtectedStrippedField,
  carriesEncrypted,
  parseBlobIds,
  stripProtectedFlags,
} from "../lib/protected.js";

import type { Hydrate } from "./index.js";

export type HydratedMessage = {
  id: string;
  nonce?: string;
  channelId: string;
  authorId?: string;
  webhook?: MessageWebhook;
  content?: string;
  systemMessage?: SystemMessage;
  attachments?: File[];
  editedAt?: Date;
  embeds?: MessageEmbed[];
  mentionIds?: string[];
  roleMentionIds?: string[];
  replyIds?: string[];
  reactions: ReactiveMap<string, ReactiveSet<string>>;
  interactions?: Interactions;
  masquerade?: Masquerade;
  pinned?: boolean;
  flags?: MessageFlags;
  /** Thread anchored to this message (server-stamped, never client-sent). */
  threadId?: string;
  /** "used /cmd" context (server-stamped by the interaction respond route). */
  commandContext?: MessageInteractionData;
  /** Interactive components (buttons / selects); bot-authored only. */
  components?: ActionRowData[];
  /**
   * Immutable poll definition (server-stamped by the poll create route,
   * never client-sent — the regular send path has no poll field).
   */
  poll?: PollDefinitionData;
  /**
   * Immutable soft-reserve sheet definition (server-stamped by the
   * softres create route, never client-sent — the regular send path has
   * no softres field). Creation-time snapshot for cold render only;
   * settings edits leave it stale by design, hydrated state wins.
   */
  softres?: SoftResDefinitionData;
  /**
   * Immutable forwarded-message snapshot (server-stamped by the forward
   * route, which verified read access on the source; the regular
   * send/edit paths have no such field, so it cannot be forged).
   */
  forwarded?: HydratedForwardedSnapshot;
  /**
   * Server-set origin attribution on a delivered crosspost copy (present
   * with the `IsCrosspost` flag). Never client-sent, so the "From {server}
   * #{channel}" line always derives from authoritative ids.
   */
  crosspost?: CrosspostInfoData;
  /**
   * Local dynamic poll state (counts / closed / own ballot). NOT hydrated
   * from message wire data — stamped by fetchPoll / vote responses and the
   * PollVoteUpdate / PollClose events.
   */
  pollState?: PollState;
  /**
   * Local dynamic soft-reserve state (reserves / counts / lock). NOT
   * hydrated from message wire data — stamped by fetchSoftRes / reserve
   * responses and the SoftresReserveUpdate / SoftresSheetUpdate events.
   */
  softresState?: SoftResState;
  /**
   * Local marker: ephemeral interaction response (delivered only to this
   * user, never persisted). Deliberately NOT hydrated from wire data — the
   * InteractionEphemeralMessage event handler stamps it directly onto the
   * underlying object, so a hostile server cannot mark persisted messages
   * "ephemeral" (which would suppress notifications and lie in the UI).
   */
  ephemeral?: boolean;
  /**
   * When the server will delete this message (a disappearing direct
   * message), from the wire `ephemeral.expires_at`. Only a string that
   * parses sets it. Unrelated to the local `ephemeral` marker above: the
   * wire `ephemeral` lands here and never there.
   */
  ephemeralExpiresAt?: Date;
  /**
   * End-to-end encrypted payload of a Protected-channel row, kept as the
   * server sent it for the E2EE adapter to decrypt. Its presence marks the
   * row protected (the server refuses it elsewhere), so the server-controlled
   * fields in `PROTECTED_STRIPPED_FIELDS` are never stored alongside it.
   */
  encrypted?: EncryptedPayload;
  /**
   * Ids of the ciphertext blobs of a Protected-channel row's files (S3), kept
   * for the E2EE adapter. Set when the row is stored and never by an update.
   */
  blobIds?: string[];
};

type MessageInput = Merge<Message> & {
  thread_id?: string;
  command_context?: MessageInteractionData;
  components?: ActionRowData[];
  poll?: PollDefinitionData;
  softres?: SoftResDefinitionData;
  forwarded?: ForwardedSnapshotData;
  crosspost?: CrosspostInfoData;
  encrypted?: EncryptedPayload;
  ephemeral?: MessageEphemeralWire | null;
  blob_ids?: string[];
};

/**
 * Whether a wire message is a protected row whose server-controlled text
 * must not be stored (plan D25): it carries `encrypted`, or its channel is
 * protected or pinned on this client, or in a server held as Protected
 * (`Client.stripsPlainRows`). The one exception (S4, design 9.5):
 * a row without `encrypted` that the channel's verified reveal covers
 * (`Client.revealPreProtectRows`); with no reveal the answer is unchanged.
 * @param message Wire message
 * @param ctx Client
 */
function isProtectedRow(message: MessageInput, ctx: unknown): boolean {
  if (carriesEncrypted(message)) return true;
  const client = ctx as Client | undefined;
  if (
    typeof message.channel !== "string" ||
    client?.stripsPlainRows?.(message.channel) !== true
  ) {
    return false;
  }

  return !(
    typeof message._id === "string" &&
    client.protectedHistory?.covers(message.channel, {
      id: message._id,
      encrypted: carriesEncrypted(message),
    }) === true
  );
}

/**
 * Keep a field stripped from a plaintext row of a protected or pinned
 * channel in the client's in-memory stash, so a later verified reveal can
 * store it. Never for a row that carries `encrypted`, a row without an id
 * or a channel (a partial update), or a channel that can take no reveal.
 * @param message Wire message
 * @param ctx Client
 * @param key Hydrated key
 * @param plain Plain hydration of the field
 */
function stashStripped(
  message: MessageInput,
  ctx: unknown,
  key: keyof HydratedMessage,
  plain: (message: MessageInput, ctx: unknown) => unknown,
): void {
  if (carriesEncrypted(message)) return;
  const client = ctx as Client | undefined;
  const history = client?.protectedHistory;
  if (
    !history ||
    typeof message._id !== "string" ||
    typeof message.channel !== "string" ||
    client.isProtectedChannel?.(message.channel) !== true ||
    !history.canReveal(message.channel)
  ) {
    return;
  }

  let value: unknown;
  try {
    value = plain(message, ctx);
  } catch {
    return;
  }

  if (value !== undefined) {
    history.stashField(message.channel, message._id, key, value);
  }
}

/**
 * Hydrated key each stripped wire field lands on.
 */
const STRIPPED_TARGETS = {
  content: "content",
  embeds: "embeds",
  attachments: "attachments",
  masquerade: "masquerade",
  interactions: "interactions",
  components: "components",
  system: "systemMessage",
  replies: "replyIds",
  mentions: "mentionIds",
  role_mentions: "roleMentionIds",
  poll: "poll",
  softres: "softres",
  forwarded: "forwarded",
  crosspost: "crosspost",
  command_context: "commandContext",
  webhook: "webhook",
  thread_id: "threadId",
} as const satisfies Record<ProtectedStrippedField, keyof HydratedMessage>;

/**
 * Hydrated keys a protected row is stored without (`flags` aside, which
 * only loses its mass-mention bits).
 */
export const PROTECTED_STRIPPED_KEYS: readonly (keyof HydratedMessage)[] =
  PROTECTED_STRIPPED_FIELDS.map((field) => STRIPPED_TARGETS[field]);

type MessageFunctions = Hydrate<MessageInput, HydratedMessage>["functions"];

/**
 * Wrap the hydration of every stripped field so a protected row stores
 * `undefined` there, and clear its mass-mention flag bits. What is stripped
 * from a plaintext row is stashed (see {@link stashStripped}).
 * @param functions Plain hydration functions
 */
function withProtectedStripping(functions: MessageFunctions): MessageFunctions {
  const out = { ...functions } as Record<
    keyof HydratedMessage,
    (message: MessageInput, ctx: unknown) => unknown
  >;

  for (const field of PROTECTED_STRIPPED_FIELDS) {
    const key = STRIPPED_TARGETS[field];
    const plain = out[key];
    out[key] = (message, ctx) => {
      if (!isProtectedRow(message, ctx)) return plain(message, ctx);
      stashStripped(message, ctx, key, plain);
      return undefined;
    };
  }

  const flags = out.flags;
  out.flags = (message, ctx) => {
    const value = flags(message, ctx) as number | undefined;
    if (value == null || !isProtectedRow(message, ctx)) return value;
    const stripped = stripProtectedFlags(value);
    if (stripped !== value) stashStripped(message, ctx, "flags", () => value);
    return stripped;
  };

  return out as MessageFunctions;
}

export const messageHydration: Hydrate<
  // `thread_id`/`command_context`/`components`/`encrypted`/`blob_ids` are
  // additive; stoat-api 0.13.5 predates them.
  MessageInput,
  HydratedMessage
> = {
  keyMapping: {
    _id: "id",
    channel: "channelId",
    author: "authorId",
    system: "systemMessage",
    edited: "editedAt",
    mentions: "mentionIds",
    replies: "replyIds",
    thread_id: "threadId",
    command_context: "commandContext",
    components: "components",
    poll: "poll",
    softres: "softres",
    forwarded: "forwarded",
    crosspost: "crosspost",
    encrypted: "encrypted",
    // The disappearing-message timer, never the local `ephemeral` marker
    ephemeral: "ephemeralExpiresAt",
    blob_ids: "blobIds",
  },
  functions: withProtectedStripping({
    id: (message) => message._id,
    nonce: (message) => message.nonce!,
    channelId: (message) => message.channel,
    authorId: (message) => message.author,
    webhook: (message, ctx) =>
      message.webhook
        ? new MessageWebhook(ctx as Client, message.webhook, message.author)
        : undefined,
    content: (message) => message.content!,
    systemMessage: (message, ctx) =>
      SystemMessage.from(ctx as Client, message, message.system!),
    attachments: (message, ctx) =>
      message.attachments!.map((file) => new File(ctx as Client, file)),
    editedAt: (message) => new Date(message.edited!),
    embeds: (message, ctx) =>
      message.embeds!.map((embed) => MessageEmbed.from(ctx as Client, embed)),
    mentionIds: (message) => message.mentions!,
    roleMentionIds: (message) => message.role_mentions!,
    replyIds: (message) => message.replies!,
    reactions: (message) => {
      const map = new ReactiveMap<string, ReactiveSet<string>>();
      if (message.reactions) {
        for (const reaction of Object.keys(message.reactions)) {
          map.set(reaction, new ReactiveSet(message.reactions![reaction]));
        }
      }
      return map;
    },
    interactions: (message) => message.interactions,
    masquerade: (message) => message.masquerade!,
    pinned: (message) => message.pinned!,
    // Strip the reserved client-only `Encrypted` bit from anything hydrated:
    // a message's encrypted-ness is tracked out-of-band by the native E2EE
    // bridge, never in a server-deliverable flag (which could be forged to
    // fake a lock).
    flags: (message) =>
      message.flags == null
        ? message.flags!
        : message.flags & ~MessageFlags.Encrypted,
    threadId: (message) => message.thread_id,
    commandContext: (message) => message.command_context,
    components: (message) => message.components,
    poll: (message) => message.poll,
    softres: (message) => message.softres,
    forwarded: (message, ctx) =>
      message.forwarded
        ? {
            messageId: message.forwarded.message_id,
            channelId: message.forwarded.channel_id,
            serverId: message.forwarded.server_id,
            authorId: message.forwarded.author_id,
            content: message.forwarded.content,
            attachments: message.forwarded.attachments?.map(
              (file) => new File(ctx as Client, file),
            ),
            originalSentAt: new Date(message.forwarded.original_sent_at),
          }
        : undefined,
    crosspost: (message) => message.crosspost,
    // Never from wire data — dynamic state lives in the polls routes and
    // the PollVoteUpdate/PollClose events, not on the message payload.
    pollState: () => undefined,
    // Never from wire data — dynamic state lives in the softres routes
    // and the SoftresReserveUpdate/SoftresSheetUpdate events.
    softresState: () => undefined,
    // Deliberately ignores wire data (a hostile server must not be able to
    // stamp persisted messages "ephemeral"); the
    // InteractionEphemeralMessage handler sets the flag directly. The wire
    // `ephemeral` is mapped to `ephemeralExpiresAt` and never reaches this.
    ephemeral: () => undefined,
    // Only a string that parses: `new Date(null)` would be 1970
    ephemeralExpiresAt: (message) => parseEphemeralExpiresAt(message.ephemeral),
    // Kept as-is for the E2EE adapter (plan 4.1); never interpreted here.
    encrypted: (message) => message.encrypted ?? undefined,
    blobIds: (message) => parseBlobIds(message.blob_ids),
  }),
  initialHydration: () => ({
    reactions: new ReactiveMap(),
  }),
};

/**
 * Flags attributed to messages
 */
export enum MessageFlags {
  /**
   * Message will not send push / desktop notifications.
   * NOTE: this one is a MASK (`flags & 1`), not a bit position; the server
   * special-cases it the same way. Read it via `Message.isSuppressed`.
   */
  SuppressNotifications = 1,
  /**
   * Message will mention all users who can see the channel — a bit
   * POSITION (stored as `1 << 2`), NOT a mask. Test via
   * {@link messageFlagAtPosition}.
   */
  MentionsEveryone = 2,
  /**
   * Message will mention all users who are online and can see the channel.
   * This cannot be true if MentionsEveryone is true. A bit POSITION (stored
   * as `1 << 3`), NOT a mask. Test via {@link messageFlagAtPosition}.
   */
  MentionsOnline = 3,
  /**
   * Message is a bot's response to a slash-command interaction — a bit
   * POSITION like the mention flags, NOT a mask. Server-set only (the send
   * path rejects client flags above 7), so with `command_context` it proves
   * the "used /cmd" attribution. Test via {@link messageFlagAtPosition}.
   */
  Interaction = 5,
  /**
   * This origin message has been published (crossposted) from an
   * announcement channel — a bit POSITION (server `MessageFlags::Crossposted
   * = 7`), NOT a mask. Server-set only (send path rejects client flags above
   * 7), so the "Published" state cannot be forged. Test via
   * {@link messageFlagAtPosition}.
   */
  Crossposted = 7,
  /**
   * This message is a delivered crosspost copy (carries `crosspost`
   * attribution) — a bit POSITION (server `MessageFlags::IsCrosspost = 8`),
   * NOT a mask. Server-set only. Test via {@link messageFlagAtPosition}.
   */
  IsCrosspost = 8,
  /**
   * CLIENT-ASSIGNED, never sent to or received from the server: this
   * message was end-to-end encrypted and lives only in the device-local
   * store (injected by the native E2EE bridge). Drives the lock indicator.
   * NOTE: unlike the values above this is a MASK, not a bit position.
   */
  Encrypted = 1 << 30,
}

/**
 * Whether a message flag bitfield has the bit at the given POSITION set —
 * mirrors the server's `MessageFlagsValue::has` (`flags & (1 << position)`).
 * Do NOT use for {@link MessageFlags.Encrypted}, which is a mask.
 */
export function messageFlagAtPosition(
  flags: number | undefined,
  position: MessageFlags,
): boolean {
  return (((flags ?? 0) >> position) & 1) === 1;
}
