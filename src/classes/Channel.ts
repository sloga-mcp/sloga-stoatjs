import { batch, untrack } from "solid-js";

import { ReactiveMap } from "@solid-primitives/map";
import { ReactiveSet } from "@solid-primitives/set";
import type {
  Channel as APIChannel,
  Member as APIMember,
  Message as APIMessage,
  User as APIUser,
  DataEditChannel,
  DataMessageSearch,
  DataMessageSend,
  Invite,
  Override,
} from "stoat-api";
import type { APIRoutes } from "stoat-api";
import { decodeTime, ulid } from "ulid";

import { ChannelCollection } from "../collections/index.js";
import type {
  ChannelProtectedHistory,
  VoiceE2eeMode,
  VoiceEditData,
} from "../hydration/channel.js";
import { UNREAD_COUNT_CAP } from "../hydration/channelUnread.js";
import { hydrate } from "../hydration/index.js";
import {
  encryptedAckId,
  isPlausibleMessageUlid,
} from "../lib/encryptedMessage.js";
import {
  EncryptedOnlyBlockedError,
  type GuardedWriteKind,
} from "../lib/encryptedOnly.js";
import {
  type DataMessageSendWithEphemeral,
  assertEphemeralSendable,
} from "../lib/ephemeral.js";
import {
  ENVELOPE_ID_LIMIT,
  isMessageStatusDisabledError,
  isStatusPointer,
} from "../lib/messageStatus.js";
import {
  ProtectedChannelUnavailable,
  assertNoProtectedFiles,
  assertProtectedSendable,
} from "../lib/protected.js";
import {
  bitwiseAndEq,
  calculatePermission,
} from "../permissions/calculator.js";
import { Permission } from "../permissions/definitions.js";

import type { ChannelWebhook } from "./ChannelWebhook.js";
import type { ChannelSendData } from "./E2EE.js";
import type { File } from "./File.js";
import type { Message } from "./Message.js";
import type { Server } from "./Server.js";
import type { ServerMember } from "./ServerMember.js";
import type {
  DataCreateForumPost,
  ForumLayout,
  ForumPostResponse,
  ForumPostsResponse,
  ForumSortOrder,
  ForumTag,
} from "./Forum.js";
import type { ChannelFollowData } from "./ChannelFollow.js";
import type { ApplicationCommandData } from "./Interaction.js";
import type {
  DataWatchUpdate,
  WatchMediaData,
  WatchResult,
  WatchSessionResponse,
} from "../lib/watch.js";
import type { DataPollCreate } from "./Poll.js";
import type { DataSoftResCreate } from "./SoftRes.js";
import type { ScheduledMessageData } from "./ScheduledMessage.js";
import type { DataCreateThread, ThreadChannelData } from "./Thread.js";
import type { User } from "./User.js";
import { VoiceParticipant } from "./VoiceParticipant.js";

export type { ChannelProtectedHistory };

/**
 * Per-(channel, sound) last-trigger timestamps for the soundboard throttle.
 */
const soundboardThrottle = new Map<string, number>();

/** Watch write refused by the plain-write guard; no request was made. */
const WATCH_REFUSED = {
  ok: false as const,
  status: 0,
  error: "EncryptionRequired",
};

/**
 * What the server hands back for any LiveKit participant it mints
 * (`CreateVoiceUserResponse`). Defined locally: stoat-api 0.13.5's route table
 * predates the screen-leg route, so it goes through `apiReq`.
 *
 * The token is short-lived (10 s) by design — mint it immediately before
 * connecting, never ahead of a user-paced dialog.
 */
export type VoiceTokenResponse = {
  /** Token for authenticating with the voice server */
  token: string;
  /** Url of the LiveKit server to connect to */
  url: string;
};

/**
 * What {@link Channel.edit} accepts: the generated request plus the fields
 * the generated API type does not have yet.
 *
 * - `voice` may carry `e2ee_mode` and `allow_guests`. A key left out keeps
 *   what the server has stored.
 * - `end_call: true` lets a change of the encryption mode go through while
 *   a call is live there, by ending that call. Without it the server
 *   refuses such a change with `VoiceCallActive`.
 */
export type ChannelEditData = Omit<DataEditChannel, "voice"> & {
  voice?: VoiceEditData;
  end_call?: boolean;
};

/**
 * `GET /channels/:id/status` as it arrives, before it is checked
 */
type ChannelStatusReply = {
  enabled?: unknown;
  delivered_to?: unknown;
  opened_to?: unknown;
};

/**
 * The two message status reports, each the last path segment of its route:
 * `PUT /channels/:c/delivered/:m` and `PUT /channels/:c/opened/:m`
 */
type StatusReportKind = "delivered" | "opened";

/** One status report's state in a channel */
type StatusReportState = {
  /** Pointer waiting on its window, until it is sent */
  pending?: string;
  /** The window's timer */
  timeout?: ReturnType<typeof setTimeout>;
  /** Newest pointer the server has been asked to store */
  requested?: string;
  /** Retry of a failed request, waiting on its delay */
  retry?: ReturnType<typeof setTimeout>;
};

/**
 * Where an end-to-end encrypted message handed to
 * {@link Channel.noteEncryptedMessage} came from.
 *
 * - `incoming`: another user's message, just decrypted
 * - `own`: this account's message, sent from this device or decrypted from
 *   another of its devices
 * - `restored`: a row read back from the device's local history
 */
export type EncryptedMessageOrigin = "incoming" | "own" | "restored";

/**
 * Channel Class
 */
export class Channel {
  readonly #collection: ChannelCollection;
  readonly id: string;

  _typingTimers: Record<string, number> = {};

  voiceParticipants = new ReactiveMap<string, VoiceParticipant>();

  /**
   * User ids of joined thread members (threads only) — kept live by
   * `ThreadMemberJoin` / `ThreadMemberLeave` events and `fetchThreadMembers`.
   */
  threadMembers = new ReactiveSet<string>();

  /**
   * Construct Channel
   * @param collection Collection
   * @param id Channel Id
   */
  constructor(collection: ChannelCollection, id: string) {
    this.#collection = collection;
    this.id = id;
  }

  /**
   * Write to string as a channel mention
   * @returns Formatted String
   */
  toString(): string {
    return `<#${this.id}>`;
  }

  /**
   * Whether this object exists
   */
  get $exists(): boolean {
    return !!this.#collection.getUnderlyingObject(this.id).id;
  }

  /**
   * Time when this server was created
   */
  get createdAt(): Date {
    return new Date(decodeTime(this.id));
  }

  /**
   * Channel type
   */
  get type(): APIChannel["channel_type"] | "Thread" | "Forum" {
    return this.#collection.getUnderlyingObject(this.id).channelType;
  }

  /**
   * Absolute pathname to this channel in the client
   *
   * Threads carry their own `server` field, so they resolve to
   * `/server/:server/channel/:threadId` like any server channel.
   */
  get path(): string {
    if (this.serverId) {
      return `/server/${this.serverId}/channel/${this.id}`;
    } else {
      return `/channel/${this.id}`;
    }
  }

  /**
   * URL to this channel
   */
  get url(): string {
    return this.#collection.client.configuration?.app + this.path;
  }

  /**
   * Channel name
   */
  get name(): string {
    return this.#collection.getUnderlyingObject(this.id).name;
  }

  /**
   * Display name
   */
  get displayName(): string | undefined {
    return this.type === "SavedMessages"
      ? this.user?.username
      : this.type === "DirectMessage"
        ? this.recipient?.username
        : this.name;
  }

  /**
   * Channel description
   */
  get description(): string | undefined {
    return this.#collection.getUnderlyingObject(this.id).description;
  }

  /**
   * Channel icon
   */
  get icon(): File | undefined {
    return this.#collection.getUnderlyingObject(this.id).icon;
  }

  /**
   * Whether the conversation is active
   */
  get active(): boolean {
    return this.#collection.getUnderlyingObject(this.id).active;
  }

  /**
   * User ids of people currently typing in channel
   */
  get typingIds(): ReactiveSet<string> {
    return this.#collection.getUnderlyingObject(this.id).typingIds;
  }

  /**
   * Users currently trying in channel; none once the channel was dropped,
   * which a page still showing it may ask
   */
  get typing(): User[] {
    return [...(this.typingIds ?? [])].map(
      (id) => this.#collection.client.users.get(id)!,
    );
  }

  /**
   * User ids of recipients of the group
   */
  get recipientIds(): ReactiveSet<string> {
    return this.#collection.getUnderlyingObject(this.id).recipientIds;
  }

  /**
   * Recipients of the group; none once the channel was dropped
   */
  get recipients(): User[] {
    return [...(this.recipientIds ?? [])].map(
      (id) => this.#collection.client.users.get(id)!,
    );
  }

  /**
   * Find recipient of this DM
   */
  get recipient(): User | undefined {
    return this.type === "DirectMessage"
      ? this.recipients?.find(
          (user) => user?.id !== this.#collection.client.user!.id,
        )
      : undefined;
  }

  /**
   * User ID
   */
  get userId(): string {
    return this.#collection.getUnderlyingObject(this.id).userId!;
  }

  /**
   * User this channel belongs to
   */
  get user(): User | undefined {
    return this.#collection.client.users.get(
      this.#collection.getUnderlyingObject(this.id).userId!,
    );
  }

  /**
   * Owner ID
   */
  get ownerId(): string {
    return this.#collection.getUnderlyingObject(this.id).ownerId!;
  }

  /**
   * Owner of the group
   */
  get owner(): User | undefined {
    return this.#collection.client.users.get(
      this.#collection.getUnderlyingObject(this.id).ownerId!,
    );
  }

  /**
   * Server ID
   */
  get serverId(): string {
    return this.#collection.getUnderlyingObject(this.id).serverId!;
  }

  /**
   * Server this channel is in
   */
  get server(): Server | undefined {
    return this.#collection.client.servers.get(
      this.#collection.getUnderlyingObject(this.id).serverId!,
    );
  }

  /**
   * Whether this channel is a thread
   */
  get isThread(): boolean {
    return this.type === "Thread";
  }

  /**
   * Whether this channel is a forum
   */
  get isForum(): boolean {
    return this.type === "Forum";
  }

  /**
   * Whether this thread is a forum post (its parent is a forum)
   */
  get isForumPost(): boolean {
    return this.isThread && this.parent?.type === "Forum";
  }

  /**
   * Tags that can be applied to posts (forums only)
   */
  get tags(): ForumTag[] {
    return this.#collection.getUnderlyingObject(this.id).tags ?? [];
  }

  /**
   * Whether every post must carry at least one tag (forums only)
   */
  get requireTag(): boolean {
    return this.#collection.getUnderlyingObject(this.id).requireTag || false;
  }

  /**
   * Default ordering of the post browse view (forums only)
   */
  get defaultSort(): ForumSortOrder {
    return (
      this.#collection.getUnderlyingObject(this.id).defaultSort ??
      "LatestActivity"
    );
  }

  /**
   * Whether this forum imposes `defaultSort` on everyone (forums only).
   * The server enforces it, so a `sort` passed to {@link fetchPosts} is
   * ignored while this is set — clients should present the order as fixed
   * rather than offer a control that appears to do nothing.
   */
  get forceSort(): boolean {
    return this.#collection.getUnderlyingObject(this.id).forceSort || false;
  }

  /**
   * Layout the post browse view opens in for readers who have not picked
   * their own (forums only). Older servers omit it, which reads as Modern.
   */
  get defaultLayout(): ForumLayout {
    return (
      this.#collection.getUnderlyingObject(this.id).defaultLayout ?? "Modern"
    );
  }

  /**
   * Default auto-archive duration in minutes applied to new posts
   * (forums only; 0 = never; undefined on older servers)
   */
  get defaultAutoArchiveMinutes(): number | undefined {
    return this.#collection.getUnderlyingObject(this.id)
      .defaultAutoArchiveMinutes;
  }

  /**
   * Ids of the forum tags applied to this post (forum-post threads only)
   */
  get appliedTags(): string[] {
    return this.#collection.getUnderlyingObject(this.id).appliedTags ?? [];
  }

  /**
   * Parent channel ID (threads only)
   */
  get parentChannelId(): string | undefined {
    return this.#collection.getUnderlyingObject(this.id).parentChannelId;
  }

  /**
   * Parent channel this thread hangs off (threads only) — the source of
   * truth for permissions
   */
  get parent(): Channel | undefined {
    const id = this.parentChannelId;
    return id ? this.#collection.get(id) : undefined;
  }

  /**
   * ID of the message in the parent channel this thread was created from
   * (threads only)
   */
  get originMessageId(): string | undefined {
    return this.#collection.getUnderlyingObject(this.id).originMessageId;
  }

  /**
   * User ID of the thread creator (threads only, server-stamped)
   */
  get creatorId(): string | undefined {
    return this.#collection.getUnderlyingObject(this.id).creatorId;
  }

  /**
   * User who created this thread (threads only)
   */
  get creator(): User | undefined {
    const id = this.creatorId;
    return id ? this.#collection.client.users.get(id) : undefined;
  }

  /**
   * Whether this thread is archived (threads only, server-set)
   */
  get archived(): boolean {
    return this.#collection.getUnderlyingObject(this.id).archived || false;
  }

  /**
   * Time when this thread was archived (threads only)
   */
  get archivedTimestamp(): Date | undefined {
    return this.#collection.getUnderlyingObject(this.id).archivedTimestamp;
  }

  /**
   * Minutes of inactivity after which this thread auto-archives
   * (threads only; 0 = never, otherwise 1 up to two years)
   */
  get autoArchiveMinutes(): number | undefined {
    return this.#collection.getUnderlyingObject(this.id).autoArchiveMinutes;
  }

  /**
   * Whether this thread is locked (threads only, server-set)
   */
  get locked(): boolean {
    return this.#collection.getUnderlyingObject(this.id).locked || false;
  }

  /**
   * Permissions allowed for users in this group
   */
  get permissions(): bigint | undefined {
    return this.#collection.getUnderlyingObject(this.id).permissions;
  }

  /**
   * Default permissions for this server channel
   */
  get defaultPermissions(): { a: bigint; d: bigint } | undefined {
    return this.#collection.getUnderlyingObject(this.id).defaultPermissions;
  }

  /**
   * Role permissions for this server channel
   */
  get rolePermissions(): Record<string, { a: bigint; d: bigint }> | undefined {
    return this.#collection.getUnderlyingObject(this.id).rolePermissions;
  }

  /**
   * Whether this channel is marked as mature
   */
  get mature(): boolean {
    return this.#collection.getUnderlyingObject(this.id).nsfw;
  }

  /**
   * Whether this channel is hidden behind a click-to-reveal spoiler gate
   */
  get isSpoiler(): boolean {
    return this.#collection.getUnderlyingObject(this.id).spoiler ?? false;
  }

  /**
   * ID of the last message sent in this channel
   */
  get lastMessageId(): string | undefined {
    return this.#collection.getUnderlyingObject(this.id).lastMessageId;
  }

  /**
   * Last message sent in this channel
   */
  get lastMessage(): Message | undefined {
    return this.#collection.client.messages.get(this.lastMessageId!);
  }

  /**
   * Time when the last message was sent
   */
  get lastMessageAt(): Date | undefined {
    return this.lastMessageId
      ? new Date(decodeTime(this.lastMessageId))
      : undefined;
  }

  /**
   * Time when the channel was last updated (either created or a message was sent)
   */
  get updatedAt(): Date {
    return this.lastMessageAt ?? this.createdAt;
  }

  /**
   * Whether this channel is unread
   */
  get unread(): boolean {
    if (
      !this.lastMessageId ||
      this.type === "SavedMessages" ||
      this.#collection.client.options.channelExclusiveMuted(this)
    )
      return false;

    const unread = this.#collection.client.channelUnreads.for(this);
    return (
      (unread.lastMessageId ?? "0").localeCompare(this.lastMessageId) === -1 ||
      unread.messageMentionIds.size > 0
    );
  }

  /**
   * How many messages sit after the read pointer in this channel.
   *
   * Seeded by the server on connect (saturating at 100) and kept live from
   * incoming messages. Zero whenever the channel is not {@link unread}, and
   * also zero when the server did not supply a count — callers should fall
   * back to the plain unread indicator rather than rendering a "0".
   */
  get unreadCount(): number {
    if (!this.unread) return 0;
    return this.#collection.client.channelUnreads.for(this).unreadCount;
  }

  /**
   * Whether any unread message in this channel carries an attachment
   */
  get unreadHasAttachments(): boolean {
    if (!this.unread) return false;
    return this.#collection.client.channelUnreads.for(this)
      .unreadHasAttachments;
  }

  /**
   * Whether this channel is muted
   */
  get muted(): boolean {
    return this.#collection.client.options.channelIsMuted(this);
  }

  /**
   * Get mentions in this channel for user.
   */
  get mentions(): ReactiveSet<string> | undefined {
    if (this.type === "SavedMessages") return undefined;

    return this.#collection.client.channelUnreads.get(this.id)
      ?.messageMentionIds;
  }

  /**
   * Whether calls can be started or joined in this channel — i.e. whether the
   * server would accept a `join_call` for it.
   *
   * Direct messages always can. Groups and server text channels can only
   * while the server sent voice information that is not switched off: group
   * calling is owner opt-in server-side, and a saved configuration can be
   * disabled without being removed. The hydrated `voice` field exists exactly
   * in that case (see the channel hydration). Reporting every group as
   * callable — the previous rule — put a call card in groups whose join then
   * failed with `NotAVoiceChannel`.
   *
   * NB. subject to change as vc(2) goes to production
   */
  get isVoice(): boolean {
    return (
      this.type === "DirectMessage" ||
      typeof this.#collection.getUnderlyingObject(this.id).voice === "object"
    );
  }

  /**
   * How calls in this channel treat end-to-end encryption, as the server
   * has it set. `Automatic` for a channel with no voice settings and for a
   * server that does not have the setting.
   *
   * This is a setting, not a verdict: it never means a call is encrypted.
   */
  get voiceE2eeMode(): VoiceE2eeMode {
    return (
      this.#collection.getUnderlyingObject(this.id).voice?.e2eeMode ??
      "Automatic"
    );
  }

  /**
   * Whether the server sent an encryption mode this version does not know.
   * `voiceE2eeMode` then reads `Automatic` without that being the setting.
   */
  get voiceE2eeModeUnknown(): boolean {
    return (
      this.#collection.getUnderlyingObject(this.id).voice?.e2eeModeUnknown ??
      false
    );
  }

  /**
   * Whether guests may join calls in this channel. Only ever true on an
   * `Open` channel.
   */
  get voiceAllowGuests(): boolean {
    return (
      this.#collection.getUnderlyingObject(this.id).voice?.allowGuests ?? false
    );
  }

  /**
   * Most people allowed in this channel's call at once, when a limit is set
   */
  get voiceMaxUsers(): number | undefined {
    return this.#collection.getUnderlyingObject(this.id).voice?.maxUsers;
  }

  /**
   * URL to the channel icon
   */
  get iconURL(): string | undefined {
    return this.icon?.createFileURL() ?? this.recipient?.avatarURL;
  }

  /**
   * URL to the animated channel icon
   */
  get animatedIconURL(): string | undefined {
    return this.icon?.createFileURL(true) ?? this.recipient?.animatedAvatarURL;
  }

  /**
   * Whether this channel may be hidden to some users
   */
  get potentiallyRestrictedChannel(): string | boolean | undefined {
    if (!this.serverId) return false;
    return (
      bitwiseAndEq(this.defaultPermissions?.d ?? 0n, Permission.ViewChannel) ||
      !bitwiseAndEq(this.server!.defaultPermissions, Permission.ViewChannel) ||
      [...(this.server?.roles.keys() ?? [])].find(
        (role) =>
          bitwiseAndEq(
            this.rolePermissions?.[role]?.d ?? 0n,
            Permission.ViewChannel,
          ) ||
          bitwiseAndEq(
            this.server?.roles.get(role)?.permissions.d ?? 0n,
            Permission.ViewChannel,
          ),
      )
    );
  }

  /**
   * Permission the currently authenticated user has against this channel
   */
  get permission(): bigint {
    return calculatePermission(this.#collection.client, this);
  }

  /**
   * Check whether we have a given permission in a channel
   * @param permission Permission Names
   * @returns Whether we have this permission
   */
  havePermission(...permission: (keyof typeof Permission)[]): boolean {
    return bitwiseAndEq(
      this.permission,
      ...permission.map((x) => Permission[x]),
    );
  }

  /**
   * Check whether we have at least one of the given permissions in a channel
   * @param permission Permission Names
   * @returns Whether we have one of the permissions
   */
  orPermission(...permission: (keyof typeof Permission)[]): boolean {
    return (
      permission.findIndex((x) =>
        bitwiseAndEq(this.permission, Permission[x]),
      ) !== -1
    );
  }

  /**
   * Fetch a channel's members.
   * @requires `Group`
   * @returns An array of the channel's members.
   */
  async fetchMembers(): Promise<User[]> {
    const members = await this.#collection.client.api.get(
      `/channels/${this.id as ""}/members`,
    );

    return batch(() =>
      members.map((user) =>
        this.#collection.client.users.getOrCreate(user._id, user),
      ),
    );
  }

  /**
   * Create a webhook
   * @param name Webhook name
   * @returns The newly-created webhook
   */
  async createWebhook(name: string): Promise<ChannelWebhook> {
    this.#assertNotProtected();
    this.#guardPlainWrite("webhook");
    const webhook = await this.#collection.client.api.post(
      `/channels/${this.id as ""}/webhooks`,
      {
        name,
      },
    );

    return this.#collection.client.channelWebhooks.getOrCreate(
      webhook.id,
      webhook,
    );
  }

  /**
   * Fetch a channel's webhooks
   * @requires `TextChannel`, `Group`
   * @returns Webhooks
   */
  async fetchWebhooks(): Promise<ChannelWebhook[]> {
    const webhooks = await this.#collection.client.api.get(
      `/channels/${this.id as ""}/webhooks`,
    );

    return batch(() =>
      webhooks.map((webhook) =>
        this.#collection.client.channelWebhooks.getOrCreate(
          webhook.id,
          webhook,
        ),
      ),
    );
  }

  /**
   * Edit a channel
   * @param data Changes
   */
  async edit(data: DataEditChannel | ChannelEditData) {
    const channel = await this.#collection.client.api.patch(
      `/channels/${this.id as ""}`,
      // The body goes out as given. The generated type predates the newer
      // `voice` keys and `end_call`.
      data as DataEditChannel,
    );

    const changes = hydrate("channel", channel, this.#collection.client, false);
    // One-way: the reply never lowers the encrypted-only mark
    delete (changes as Partial<typeof changes>).e2eeOnly;

    this.#collection.updateUnderlyingObject(this.id, changes);
    this.#collection.client.noteChannelServer(this.id);
    this.#collection.client.applyE2eeOnlyFlag(
      this.id,
      (channel as { e2ee_only?: unknown }).e2ee_only,
    );
  }

  /**
   * Delete or leave a channel
   * @param leaveSilently Whether to not send a message on leave
   * @requires `DirectMessage`, `Group`, `TextChannel`
   */
  async delete(leaveSilently?: boolean): Promise<void> {
    await this.#collection.client.api.delete(`/channels/${this.id as ""}`, {
      leave_silently: leaveSilently,
    });

    if (this.type === "DirectMessage") {
      this.#collection.updateUnderlyingObject(this.id, "active", false);
      return;
    }

    this.#collection.delete(this.id);
  }

  /**
   * Add a user to a group
   * @param user_id ID of the target user
   * @requires `Group`
   */
  async addMember(user_id: string): Promise<void> {
    return await this.#collection.client.api.put(
      `/channels/${this.id as ""}/recipients/${user_id as ""}`,
    );
  }

  /**
   * Remove a user from a group
   * @param user_id ID of the target user
   * @requires `Group`
   */
  async removeMember(user_id: string): Promise<void> {
    return await this.#collection.client.api.delete(
      `/channels/${this.id as ""}/recipients/${user_id as ""}`,
    );
  }

  /**
   * Send a message
   * @param data Either the message as a string or message sending route data;
   *   `protectedFiles` (native local ids) is accepted in protected channels
   *   only and throws `ProtectedFieldRefusedClient` anywhere else
   * @requires `SavedMessages`, `DirectMessage`, `Group`, `TextChannel`
   * @returns Sent message
   */
  async sendMessage(
    data: string | (ChannelSendData & DataMessageSendWithEphemeral),
    idempotencyKey: string = ulid(),
  ): Promise<Message> {
    const msg: ChannelSendData & DataMessageSendWithEphemeral =
      typeof data === "string" ? { content: data } : data;

    // A disappearing timer goes out as the caller gave it, or the send is
    // refused before any request: dropping a bad one would send a message
    // that never disappears. The server checks the range and the channel.
    if (msg.ephemeral !== undefined) assertEphemeralSendable(msg.ephemeral);

    // Mark as silent message
    if (msg.content?.startsWith("@silent ")) {
      msg.content = msg.content.substring(8);
      msg.flags ||= 1;
      msg.flags |= 1;
    }

    // Protected-channel choke point (plan 4.1): every send to a protected
    // or pinned text channel goes to the adapter, which encrypts or THROWS.
    // There is no plaintext fallthrough and no Idempotency-Key here; the
    // adapter owns retries with the key. Refused fields throw before the
    // adapter is reached, and none is ever stripped. A pinned channel whose
    // object is not hydrated (no type yet) takes this arm too: fail closed.
    // A protected or pinned id the server now serves as any other type
    // (Thread, Group, DirectMessage, SavedMessages, ...) is refused outright,
    // before the DM / Group arms and the plaintext route (W4e PB-1).
    if (this.#collection.client.isProtectedChannel(this.id)) {
      if (this.type !== "TextChannel" && this.type !== undefined) {
        throw new ProtectedChannelUnavailable();
      }
      assertProtectedSendable(msg);
      const e2ee = this.#collection.client.e2ee;
      if (!e2ee?.handleProtectedSend) throw new ProtectedChannelUnavailable();
      return e2ee.handleProtectedSend(this, msg, idempotencyKey);
    }

    // Files encrypted for a protected channel go nowhere else: not to the
    // DM / Group arms below and not to the plaintext route
    assertNoProtectedFiles(msg);

    // Whatever the server calls the channel now, one of a Protected server
    // that isn't a known protected channel takes no message: refused before
    // the DM / Group arms, which would trust the new type
    this.#assertNoPinnedServer();

    // E2EE choke point — every DM send passes through here BEFORE the
    // plaintext path. The native layer decides the conversation's mode
    // from local truth; a non-null result means the message went out
    // end-to-end encrypted (the plaintext request below never happens).
    // Encrypt-mode failures THROW inside the adapter rather than falling
    // through — a lying or failing server can never downgrade a pinned
    // conversation to plaintext (invariants 1–3).
    if (this.type === "DirectMessage") {
      const e2ee = this.#collection.client.e2ee;
      if (e2ee) {
        const sent = await e2ee.handleDirectMessageSend(this, msg);
        if (sent) return sent;
      }
    } else if (this.type === "Group") {
      // Group DM E2EE (slice 5): same choke-point discipline as DMs — an
      // encrypted group's send THROWS on any failure, never falls through
      // to the plaintext route (a null result means the group is genuinely
      // plaintext).
      const e2ee = this.#collection.client.e2ee;
      if (e2ee) {
        const sent = await e2ee.handleGroupMessageSend(this, msg);
        if (sent) return sent;
      }
    }

    // Prepared encrypted-attachment ids must NEVER reach the plaintext
    // route (the adapter throws rather than returning null when they are
    // set; stripping here is defense in depth for adapter-less builds).
    // `protectedFiles` carries nothing here (refused above); only an empty
    // list or null is left out of the body
    const {
      e2eeAttachments: _e2eeAttachments,
      protectedFiles: _protectedFiles,
      ...plainMsg
    } = msg;

    // Reached only when no adapter sent the message encrypted
    this.#guardPlainWrite("send");

    const message = await this.#collection.client.api.post(
      `/channels/${this.id as ""}/messages`,
      plainMsg,
      {
        headers: {
          "Idempotency-Key": idempotencyKey,
        },
      },
    );

    // A response that names a protected channel is a live row (R-W4-38)
    this.#collection.client.stripLiveProtectedRow(message);
    const sent = this.#collection.client.messages.getOrCreate(
      message._id,
      message,
      true,
    );

    // The `Message` event can store this row before the answer arrives, and
    // getOrCreate then keeps that copy. An event server that predates the
    // timer drops `ephemeral` from the event, so the row would read as a
    // timed send the server ignored. Fill a missing deletion time from the
    // answer; never clear or move one the row already has.
    const answered = (message as { ephemeral?: unknown }).ephemeral;
    if (answered != null && sent.ephemeralExpiresAt === undefined) {
      const { ephemeralExpiresAt } = hydrate(
        "message",
        { ephemeral: answered } as never,
        this.#collection.client,
        false,
      );
      if (ephemeralExpiresAt !== undefined) {
        this.#collection.client.messages.updateUnderlyingObject(
          message._id,
          "ephemeralExpiresAt",
          ephemeralExpiresAt,
        );
      }
    }

    // The server has already acked the channel for us; mirror it locally.
    this.noteOwnMessage(message._id);
    return sent;
  }

  /**
   * Refuse a server-mediated plaintext route (poll, soft-reserve sheet,
   * scheduled message, thread, webhook, interaction, follow, crosspost,
   * caption, text search) in a protected or pinned channel (design 7.4).
   * Call first in an `async` method so the throw is a rejection before any
   * request.
   */
  #assertNotProtected(): void {
    if (this.#collection.client.isProtectedChannel(this.id)) {
      throw new ProtectedChannelUnavailable();
    }
  }

  /**
   * Refuse a plain write that what this device remembers of Protected
   * servers doesn't allow here (`Client.plainWriteRefusal`).
   */
  #assertNoPinnedServer(): void {
    const reason = this.#collection.client.plainWriteRefusal(this.id);
    if (reason) throw new EncryptedOnlyBlockedError(reason);
  }

  /**
   * Check a write of plain content into this channel: refused in a
   * Protected server, then up to the app's plain-write guard, if one is
   * installed. It throws to refuse. Call before the request in an `async`
   * method so the throw is a rejection.
   */
  #guardPlainWrite(kind: GuardedWriteKind): void {
    this.#collection.client.guardPlainWrite(this, kind);
  }

  /**
   * Refuse a text search of a protected or pinned channel, or in a
   * Protected server: the server holds no readable text and the query itself
   * would leak. The pinned listing (no `query`) stays allowed (design 7.4,
   * 7.5).
   */
  #guardQuery(params: { query?: string | null }): void {
    if (params.query !== undefined && params.query !== null) {
      this.#assertNotProtected();
      this.#guardPlainWrite("search");
    }
  }

  /**
   * Create a poll in this channel. The server assembles the message
   * (Poll flag + embedded definition) and counts votes authoritatively.
   * @param data Poll creation data
   * @requires a server-mediated channel; the composer additionally hides
   *   polls for E2EE conversations (they are plaintext by construction)
   * @returns The newly-created poll message
   */
  async createPoll(
    data: DataPollCreate,
    idempotencyKey: string = ulid(),
  ): Promise<Message> {
    this.#assertNotProtected();
    assertNoProtectedFiles(data);
    this.#guardPlainWrite("poll");
    const message = (await this.#collection.apiReq(
      "POST",
      `/channels/${this.id}/polls`,
      { body: { ...data, nonce: data.nonce ?? idempotencyKey } },
    )) as { _id: string };

    // The poll response is a live row as well (R-W4-38)
    this.#collection.client.stripLiveProtectedRow(message);
    const sent = this.#collection.client.messages.getOrCreate(
      message._id,
      message as never,
      true,
    );

    this.noteOwnMessage(message._id);
    return sent;
  }

  /**
   * Create a soft-reserve sheet in this channel. The server assembles the
   * message (SoftRes flag + embedded definition), validates every raid /
   * item against its checked-in catalog and counts reserves
   * authoritatively.
   * @param data Sheet creation data
   * @requires a server-mediated channel; the composer additionally hides
   *   sheets for E2EE conversations (they are plaintext by construction)
   * @returns The newly-created sheet message
   */
  async createSoftRes(
    data: DataSoftResCreate,
    idempotencyKey: string = ulid(),
  ): Promise<Message> {
    this.#assertNotProtected();
    assertNoProtectedFiles(data);
    this.#guardPlainWrite("softres");
    const message = (await this.#collection.apiReq(
      "POST",
      `/channels/${this.id}/softres`,
      { body: { ...data, nonce: data.nonce ?? idempotencyKey } },
    )) as { _id: string };

    // The sheet response is a live row as well (R-W4-38)
    this.#collection.client.stripLiveProtectedRow(message);
    const sent = this.#collection.client.messages.getOrCreate(
      message._id,
      message as never,
      true,
    );

    this.noteOwnMessage(message._id);
    return sent;
  }

  /**
   * Schedule a message for later delivery to this channel. The payload is
   * stored server-side and sent through the normal message path when due
   * (~30s jitter); permissions are re-checked at fire time.
   * @param data Message payload (same shape as a live send)
   * @param scheduledAt When to send (ms since epoch; 30s .. 30d from now)
   * @requires a server-mediated channel; the composer additionally blocks
   *   scheduling for E2EE conversations (the payload is stored plaintext)
   * @returns The pending row (also stamped into
   *   {@link Client.scheduledMessages})
   */
  async scheduleMessage(
    data: Omit<DataMessageSend, "nonce">,
    scheduledAt: number,
    idempotencyKey: string = ulid(),
  ): Promise<ScheduledMessageData> {
    this.#assertNotProtected();
    assertNoProtectedFiles(data);
    this.#guardPlainWrite("schedule");
    const row = (await this.#collection.apiReq(
      "POST",
      `/channels/${this.id}/scheduled_messages`,
      {
        body: {
          ...data,
          nonce: idempotencyKey,
          scheduled_at: scheduledAt,
        },
      },
    )) as ScheduledMessageData;

    const client = this.#collection.client;
    if (!client.refusesPlainRow({ channel: row.channel })) {
      client.scheduledMessages.set(row._id, row);
    }
    return row;
  }

  /**
   * Fetch the current user's pending scheduled messages in this channel
   * (strictly author-scoped server-side), refreshing
   * {@link Client.scheduledMessages}. Rows of a Protected server's channel
   * are left out: a scheduled message is always readable.
   */
  async fetchScheduledMessages(): Promise<ScheduledMessageData[]> {
    const client = this.#collection.client;
    const rows = (
      (await this.#collection.apiReq(
        "GET",
        `/channels/${this.id}/scheduled_messages`,
      )) as ScheduledMessageData[]
    ).filter(
      (row) =>
        !client.refusesPlainRow({ channel: this.id }) &&
        !client.refusesPlainRow({ channel: row.channel }),
    );

    const map = client.scheduledMessages;
    // Replace this channel's entries wholesale — a row may have fired or
    // been cancelled while we were away.
    for (const [id, row] of map) {
      if (row.channel === this.id) map.delete(id);
    }
    for (const row of rows) {
      map.set(row._id, row);
    }

    return rows;
  }

  /**
   * Cancel one of the current user's pending scheduled messages in this
   * channel. Fails once the delivery daemon has claimed the row.
   */
  async cancelScheduledMessage(id: string): Promise<void> {
    await this.#collection.apiReq(
      "DELETE",
      `/channels/${this.id}/scheduled_messages/${id}`,
    );

    this.#collection.client.scheduledMessages.delete(id);
  }

  /**
   * Fetch a message by its ID
   * @param messageId ID of the target message
   * @requires `SavedMessages`, `DirectMessage`, `Group`, `TextChannel`
   * @returns Message
   */
  async fetchMessage(messageId: string): Promise<Message> {
    const message = await this.#collection.client.api.get(
      `/channels/${this.id as ""}/messages/${messageId as ""}`,
    );

    // Another row of this channel is not the one asked for either
    if (message?._id !== messageId) {
      throw new Error("Message is not the one that was asked for");
    }

    const row = this.#collection.client.messages.getOrCreateIn(
      this.id,
      message,
    );
    if (!row) throw new Error("Message is not in this channel");
    this.#decryptProtected([row]);
    return row;
  }

  /**
   * Store the rows a fetch of this channel answered. A row that names
   * another channel is dropped before it is hydrated (see
   * `MessageCollection.getOrCreateIn`), so what comes back holds rows of
   * this channel only.
   * @param messages Rows from the response
   */
  #storeFetched(messages: APIMessage[]): Message[] {
    const rows: Message[] = [];
    for (const message of messages) {
      const row = this.#collection.client.messages.getOrCreateIn(
        this.id,
        message,
      );
      if (row) rows.push(row);
    }
    return rows;
  }

  /**
   * Hand fetched protected rows to the E2EE adapter to decrypt (fire and
   * forget; the rows are already stored without server text). Every row
   * of a protected or pinned channel goes, and elsewhere any row that
   * carries `encrypted`.
   * @param rows Fetched messages
   */
  #decryptProtected(rows: Message[]): void {
    const client = this.#collection.client;
    const batchRows = client.isProtectedChannel(this.id)
      ? rows
      : rows.filter((row) => row.encrypted !== undefined);
    if (!batchRows.length) return;

    try {
      client.e2ee?.decryptProtectedHistory?.(this, batchRows);
    } catch {
      console.error("[protected] decryptProtectedHistory failed", {
        channelId: this.id,
      });
    }
  }

  /**
   * Fetch multiple messages from a channel
   * @param params Message fetching route data
   * @requires `SavedMessages`, `DirectMessage`, `Group`, `TextChannel`
   * @returns Messages
   */
  async fetchMessages(
    params?: Omit<
      (APIRoutes & {
        method: "get";
        path: "/channels/{target}/messages";
      })["params"],
      "include_users"
    >,
  ): Promise<Message[]> {
    // E2EE conversations render from the device-local store — the server
    // holds only transit ciphertext (see `E2EEAdapter.fetchLocalHistory`).
    // Applies to both 1:1 DMs and encrypted groups (slice 5).
    if (this.type === "DirectMessage" || this.type === "Group") {
      const e2ee = this.#collection.client.e2ee;
      if (e2ee) {
        const local = await e2ee.fetchLocalHistory(this, params);
        if (local) return local;
      }
    }

    const messages = (await this.#collection.client.api.get(
      `/channels/${this.id as ""}/messages`,
      { ...params },
    )) as APIMessage[];

    const rows = batch(() => this.#storeFetched(messages));
    this.#decryptProtected(rows);
    return rows;
  }

  /**
   * Fetch multiple messages from a channel including the users that sent them
   * @param params Message fetching route data
   * @requires `SavedMessages`, `DirectMessage`, `Group`, `TextChannel`
   * @returns Object including messages and users
   */
  async fetchMessagesWithUsers(
    params?: Omit<
      (APIRoutes & {
        method: "get";
        path: "/channels/{target}/messages";
      })["params"],
      "include_users"
    >,
  ): Promise<{
    messages: Message[];
    users: User[];
    members: ServerMember[] | undefined;
  }> {
    // E2EE conversations render from the device-local store; DM and group
    // users are already known locally (slice 5)
    if (this.type === "DirectMessage" || this.type === "Group") {
      const e2ee = this.#collection.client.e2ee;
      if (e2ee) {
        const local = await e2ee.fetchLocalHistory(this, params);
        if (local) {
          return { messages: local, users: [], members: undefined };
        }
      }
    }

    const data = (await this.#collection.client.api.get(
      `/channels/${this.id as ""}/messages`,
      { ...params, include_users: true },
    )) as { messages: APIMessage[]; users: APIUser[]; members?: APIMember[] };

    const result = batch(() => ({
      messages: this.#storeFetched(data.messages),
      users: data.users.map((user) =>
        this.#collection.client.users.getOrCreate(user._id, user),
      ),
      members: data.members?.map((member) =>
        this.#collection.client.serverMembers.getOrCreate(member._id, member),
      ),
    }));
    this.#decryptProtected(result.messages);
    return result;
  }

  /**
   * Search for messages
   * @param params Message searching route data
   * @requires `SavedMessages`, `DirectMessage`, `Group`, `TextChannel`
   * @returns Messages
   */
  async search(
    params: Omit<DataMessageSearch, "include_users">,
  ): Promise<Message[]> {
    this.#guardQuery(params);
    const messages = (await this.#collection.client.api.post(
      `/channels/${this.id as ""}/search`,
      params,
    )) as APIMessage[];

    const rows = batch(() => this.#storeFetched(messages));
    this.#decryptProtected(rows);
    return rows;
  }

  /**
   * Search for messages including the users that sent them
   * @param params Message searching route data
   * @requires `SavedMessages`, `DirectMessage`, `Group`, `TextChannel`
   * @returns Object including messages and users
   */
  async searchWithUsers(
    params: Omit<DataMessageSearch, "include_users">,
  ): Promise<{
    messages: Message[];
    users: User[];
    members: ServerMember[] | undefined;
  }> {
    this.#guardQuery(params);
    const data = (await this.#collection.client.api.post(
      `/channels/${this.id as ""}/search`,
      {
        ...params,
        include_users: true,
      },
    )) as { messages: APIMessage[]; users: APIUser[]; members?: APIMember[] };

    const result = batch(() => ({
      messages: this.#storeFetched(data.messages),
      users: data.users.map((user) =>
        this.#collection.client.users.getOrCreate(user._id, user),
      ),
      members: data.members?.map((member) =>
        this.#collection.client.serverMembers.getOrCreate(member._id, member),
      ),
    }));
    this.#decryptProtected(result.messages);
    return result;
  }

  /**
   * Delete many messages by their IDs
   * @param ids List of message IDs
   * @requires `SavedMessages`, `DirectMessage`, `Group`, `TextChannel`
   */
  async deleteMessages(ids: string[]): Promise<void> {
    await this.#collection.client.api.delete(
      `/channels/${this.id as ""}/messages/bulk`,
      {
        ids,
      },
    );
  }

  /**
   * Create an invite to the channel
   * @requires `TextChannel`
   * @returns Newly created invite code
   */
  async createInvite(): Promise<Invite> {
    return await this.#collection.client.api.post(
      `/channels/${this.id as ""}/invites`,
    );
  }

  /**
   * Create a thread under this channel
   * @param data Thread creation data
   * @param fromMessageId Anchor the thread to an existing message in this
   *   channel (`POST .../messages/{msg}/threads`); omit for a standalone thread
   * @requires `TextChannel` — the server rejects DM / Group / SavedMessages /
   *   Thread parents (E2EE conversations can never host a thread, fail-closed);
   *   a protected or pinned channel is refused before any request (the
   *   thread name would be sent in plaintext)
   * @returns The newly-created thread
   */
  async createThread(
    data: DataCreateThread,
    fromMessageId?: string,
  ): Promise<Channel> {
    this.#assertNotProtected();
    assertNoProtectedFiles(data);
    this.#guardPlainWrite("thread");
    const thread = (await this.#collection.apiReq(
      "POST",
      fromMessageId
        ? `/channels/${this.id}/messages/${fromMessageId}/threads`
        : `/channels/${this.id}/threads`,
      { body: data },
    )) as ThreadChannelData;

    const channel = this.#collection.getOrCreate(thread._id, thread, true);
    // The server auto-joins the creator; reflect that immediately.
    const self = this.#collection.client.user;
    if (self) channel.threadMembers.add(self.id);
    // The WS ChannelCreate for our own creation is deduplicated (the channel
    // is already cached), so emit threadCreate locally too — otherwise the
    // creating device never sees it.
    this.#collection.client.emit("threadCreate", channel);
    return channel;
  }

  /**
   * Fetch threads under this channel
   * @param params archived: list archived instead of active threads;
   *   before: ULID pagination cursor; limit: 1..=100
   * @requires `TextChannel`
   * @returns Threads sorted by last activity, descending
   */
  async fetchThreads(params?: {
    archived?: boolean;
    before?: string;
    limit?: number;
  }): Promise<Channel[]> {
    const threads = (await this.#collection.apiReq(
      "GET",
      `/channels/${this.id}/threads`,
      { query: params },
    )) as ThreadChannelData[];

    return batch(() =>
      threads.map((thread) => this.#collection.getOrCreate(thread._id, thread)),
    );
  }

  /**
   * Join this thread as the current user
   * @requires `Thread`
   */
  async joinThread(): Promise<void> {
    await this.#collection.apiReq(
      "PUT",
      `/channels/${this.id}/thread_members/@me`,
    );

    const self = this.#collection.client.user;
    if (self) this.threadMembers.add(self.id);
  }

  /**
   * Leave this thread, or remove another member from it
   * @param userId Member to remove (defaults to the current user; removing
   *   others requires `ManageChannel` on the parent)
   * @requires `Thread`
   */
  async leaveThread(userId?: string): Promise<void> {
    await this.#collection.apiReq(
      "DELETE",
      `/channels/${this.id}/thread_members/${userId ?? "@me"}`,
    );

    const id = userId ?? this.#collection.client.user?.id;
    if (id) this.threadMembers.delete(id);
  }

  /**
   * Fetch this thread's members, refreshing {@link threadMembers}
   * @requires `Thread`
   * @returns User ids of joined members
   */
  async fetchThreadMembers(): Promise<string[]> {
    // The server returns a plain array of user ids.
    const members = (await this.#collection.apiReq(
      "GET",
      `/channels/${this.id}/thread_members`,
    )) as string[];

    batch(() => {
      this.threadMembers.clear();
      for (const userId of members) {
        this.threadMembers.add(userId);
      }
    });

    return members;
  }

  /**
   * Create a post in this forum
   * @param data Post creation data (title, tags, starter message)
   * @requires `Forum` — the server rejects every other channel type; a
   *   protected or pinned id (one a server relabelled as a forum) is
   *   refused before any request (the title and starter are plaintext)
   * @returns The newly-created post and its starter message
   */
  async createPost(
    data: DataCreateForumPost,
  ): Promise<{ post: Channel; message: Message }> {
    this.#assertNotProtected();
    assertNoProtectedFiles(data);
    assertNoProtectedFiles(data.message ?? {});
    this.#guardPlainWrite("post");
    const response = (await this.#collection.apiReq(
      "POST",
      `/channels/${this.id}/posts`,
      { body: data },
    )) as ForumPostResponse;

    const post = this.#collection.getOrCreate(
      response.post._id,
      response.post,
      true,
    );
    // The server auto-joins the creator; reflect that immediately.
    const self = this.#collection.client.user;
    if (self) post.threadMembers.add(self.id);
    // The WS ChannelCreate for our own creation is deduplicated (the channel
    // is already cached), so emit threadCreate locally too.
    this.#collection.client.emit("threadCreate", post);

    // The starter in the response is a live row as well (R-W4-38)
    this.#collection.client.stripLiveProtectedRow(response.message);
    const message = this.#collection.client.messages.getOrCreate(
      response.message._id,
      response.message,
    );

    // The forum's last message becomes the post id and the starter shares
    // it; the server acks both for us.
    this.noteOwnMessage(response.post._id);
    post.noteOwnMessage(response.message._id);
    return { post, message };
  }

  /**
   * Store the starter or last messages a forum listing answered. They
   * belong to the posts, not to this channel, so the fetch guard of
   * `#storeFetched` does not fit; but a forum listing never carries a row
   * of a protected or pinned channel or of a Protected server, so one that
   * names such a channel (or an id already cached in one) is dropped before
   * it is hydrated.
   * @param messages Rows from the response
   */
  #storePostRows(messages: APIMessage[]): Message[] {
    const client = this.#collection.client;
    const rows: Message[] = [];
    for (const message of messages) {
      if (
        typeof message?.channel !== "string" ||
        client.stripsPlainRows(message.channel)
      ) {
        console.warn("[messages] dropped a forum row of a protected channel", {
          channelId: this.id,
        });
        continue;
      }

      const row = client.messages.getOrCreate(message._id, message);
      if (client.stripsPlainRows(row.channelId)) continue;
      rows.push(row);
    }
    return rows;
  }

  /**
   * Fetch posts of this forum
   * @param params sort: latest_activity (default) | creation_date;
   *   tag: filter to a tag id; archived: list archived posts instead;
   *   before: cursor on the sort key; limit: 1..=100;
   *   includeStarters: also fetch each post's starter message;
   *   includeStats: also fetch each post's reply count and last message
   *   (the server omits both without ReadMessageHistory);
   *   includeUsers: also fetch the users and members who created the posts
   *   and wrote the returned starters and last messages
   * @requires `Forum`
   * @returns Posts, plus starter messages when requested; `lastMessages`
   *   holds each post's last message (empty when not sent); `stats` maps a
   *   post id to its reply count and last message id, and is `undefined`
   *   (not an empty map) whenever the server sent no stats — not requested,
   *   no ReadMessageHistory, or an older server. Fetched users and members
   *   are cached on the client rather than returned. Counts are per-fetch
   *   values and are not kept up to date on the post.
   */
  async fetchPosts(params?: {
    /** Ignored by forums with `forceSort` set; those answer in their own order. */
    sort?: "latest_activity" | "creation_date" | "alphabetical";
    tag?: string;
    archived?: boolean;
    before?: string;
    limit?: number;
    includeStarters?: boolean;
    includeStats?: boolean;
    includeUsers?: boolean;
  }): Promise<{
    posts: Channel[];
    starters?: Message[];
    lastMessages: Message[];
    stats?: Map<string, { replies: number; lastMessageId?: string }>;
  }> {
    const { includeStarters, includeStats, includeUsers, ...rest } =
      params ?? {};
    const response = (await this.#collection.apiReq(
      "GET",
      `/channels/${this.id}/posts`,
      {
        query: {
          ...rest,
          include_starters: includeStarters,
          // Only sent when set, so callers that never ask for them send
          // exactly the query they did before these existed.
          ...(includeStats ? { include_stats: true } : {}),
          ...(includeUsers ? { include_users: true } : {}),
        },
      },
    )) as ForumPostsResponse;

    return batch(() => {
      // Post creators and message authors, cached for the rows to resolve.
      response.users?.forEach((user) =>
        this.#collection.client.users.getOrCreate(user._id, user),
      );
      response.members?.forEach((member) =>
        this.#collection.client.serverMembers.getOrCreate(member._id, member),
      );

      return {
        posts: response.posts.map((post) =>
          this.#collection.getOrCreate(post._id, post),
        ),
        starters: response.starters && this.#storePostRows(response.starters),
        lastMessages: this.#storePostRows(response.last_messages ?? []),
        stats: response.stats
          ? new Map<string, { replies: number; lastMessageId?: string }>(
              response.stats.map((entry) => [
                entry._id,
                {
                  replies: entry.replies,
                  lastMessageId: entry.last_message_id,
                },
              ]),
            )
          : undefined,
      };
    });
  }

  /**
   * Edit the tags applied to this forum post
   * @param tags Tag ids (replaces the whole set; moderated tags require
   *   `ManageChannel` on the forum)
   * @requires `Thread` whose parent is a `Forum`
   */
  async editAppliedTags(tags: string[]): Promise<void> {
    await this.edit({ applied_tags: tags } as DataEditChannel);
  }

  /**
   * Fetch the slash commands invocable in this channel: commands of bots
   * present in this server/group, merged from the server and global scopes.
   * Empty for DMs and saved messages (interactions are structurally
   * excluded there, E2EE fail-closed).
   */
  async fetchCommands(): Promise<ApplicationCommandData[]> {
    return (await this.#collection.apiReq(
      "GET",
      `/channels/${this.id}/commands`,
    )) as ApplicationCommandData[];
  }

  /**
   * Invoke a slash command in this channel
   * @param commandId Id of the command (from {@link fetchCommands})
   * @param options Option values keyed by option name (all values are
   *   strings on the wire; the server validates them against the command's
   *   typed schema)
   * @returns Id of the created interaction — the bot's reply arrives as a
   *   regular message carrying `commandContext`
   */
  async createInteraction(
    commandId: string,
    options?: Record<string, string>,
  ): Promise<string> {
    this.#assertNotProtected();
    this.#guardPlainWrite("interaction");
    const response = (await this.#collection.apiReq(
      "POST",
      `/channels/${this.id}/interactions`,
      { body: { command_id: commandId, options: options ?? {} } },
    )) as { interaction_id: string };
    return response.interaction_id;
  }

  /**
   * Interact with a component (button / select) on a bot message in this
   * channel
   * @param messageId Message the component lives on
   * @param customId Custom id of the clicked component
   * @param values Selected values (selects only; exactly one)
   * @returns Id of the created interaction — the bot answers with a new
   *   message or by editing the component's message
   */
  async interactWithMessage(
    messageId: string,
    customId: string,
    values?: string[],
  ): Promise<string> {
    this.#assertNotProtected();
    this.#guardPlainWrite("interaction");
    const response = (await this.#collection.apiReq(
      "POST",
      `/channels/${this.id}/messages/${messageId}/interact`,
      {
        body: {
          custom_id: customId,
          ...(values && values.length ? { values } : {}),
        },
      },
    )) as { interaction_id: string };
    return response.interaction_id;
  }

  /**
   * Archive this thread (requires `ManageChannel` on the parent, or being
   * the thread's creator)
   * @requires `Thread`
   */
  archive(): Promise<void> {
    return this.edit({ archived: true });
  }

  /**
   * Unarchive this thread (requires `ManageChannel` on the parent, or being
   * the thread's creator)
   * @requires `Thread`
   */
  unarchive(): Promise<void> {
    return this.edit({ archived: false });
  }

  #ackTimeout?: number;
  #ackLimit?: number;
  #manuallyMarked?: boolean;
  /** Message id waiting on the debounce, until it is sent */
  #ackPending?: string;
  /** Newest message id the server has been asked to store */
  #ackRequested?: string;

  /**
   * Send the acknowledgement request, retrying a failed attempt twice.
   *
   * Before this, a failed request was dropped on the floor: the local state
   * said "read", the server was never told, and the next cold load showed
   * the channel unread again. A retry is skipped once a newer ack has been
   * requested for this channel, since replaying the older one would move
   * the server's pointer backwards.
   * @param messageId Message id to store as the read pointer
   * @param attempt Zero-based attempt counter
   * @param keepalive Send in a way that survives the page going away
   */
  #sendAck(messageId: string, attempt = 0, keepalive = false): void {
    // A retry fires later, and by then a newer ack may have been requested.
    if (attempt > 0 && this.#ackRequested !== messageId) return;

    const client = this.#collection.client;
    this.#ackRequested = messageId;

    const request: Promise<unknown> = keepalive
      ? fetch(
          `${client.options.baseURL}/channels/${this.id}/ack/${messageId}`,
          {
            method: "PUT",
            headers: client.api.auth,
            keepalive: true,
          },
        ).then((response) => {
          if (!response.ok) throw new Error(`ack failed: ${response.status}`);
        })
      : client.api.put(`/channels/${this.id}/ack/${messageId as ""}`);

    request.catch(() => {
      if (this.#ackRequested !== messageId) return;
      if (attempt >= 2) {
        console.warn(`[stoat.js] ack for ${this.id} failed after 3 attempts`);
        return;
      }

      setTimeout(
        () => this.#sendAck(messageId, attempt + 1),
        2000 * (attempt + 1),
      );
    });
  }

  /**
   * Send any acknowledgement still waiting on the debounce, right now and in
   * a way that survives the page going away. Called for every channel from
   * {@link Client.flushAcks} on `pagehide`, so a read made in the last
   * second and a half before a reload is not lost.
   */
  flushAck(): void {
    // Delivered and opened reports waiting on their windows go with the acks
    for (const kind of ["delivered", "opened"] as const) {
      if (this.#reports[kind].timeout !== undefined) {
        this.#sendReport(kind, true);
      }
    }

    const messageId = this.#ackPending;
    if (this.#ackTimeout === undefined || !messageId) return;

    clearTimeout(this.#ackTimeout);
    this.#ackTimeout = undefined;
    this.#ackLimit = undefined;
    this.#ackPending = undefined;
    this.#sendAck(messageId, 0, true);
  }

  /**
   * Mark a channel as read
   * @param message Last read message or its ID
   * @param skipRateLimiter Whether to skip the internal rate limiter
   * @param skipRequest For internal updates only
   * @param skipNextMarking For internal usage only
   * @requires `SavedMessages`, `DirectMessage`, `Group`, `TextChannel`
   */
  async ack(
    message?: Message | string,
    skipRateLimiter?: boolean,
    skipRequest?: boolean,
    skipNextMarking?: boolean,
  ): Promise<void> {
    // Ephemeral messages have no server-side existence; acking their ULID
    // (minted at respond time, so newer than every persisted message)
    // would move the unread pointer past real messages. Message.ack()
    // already guards this — this covers direct library consumers.
    if (typeof message === "object" && message?.isEphemeral) {
      message = undefined;
    }

    if (!message && this.#manuallyMarked) {
      this.#manuallyMarked = false;
      return;
    }
    // Skip the next unread marking
    else if (skipNextMarking) {
      this.#manuallyMarked = true;
      // A "mark as unread" also holds against noteOpened until a newer
      // message arrives
      this.#openedHold = this.lastMessageId;
    }

    const resolvedId =
      (typeof message === "string" ? message : message?.id) ??
      this.lastMessageId ??
      ulid();

    // An encrypted message is acked by its padded id, both here and on the
    // server. Every recipient device holds its own copy of one send under
    // its own envelope id; the padded id sorts at or after all of them, so
    // reading the message on one device clears it on the others.
    const lastMessageId =
      this.#collection.client.e2ee?.isEncryptedMessage(resolvedId) === true
        ? encryptedAckId(resolvedId)
        : resolvedId;

    const channelUnread = this.#collection.client.channelUnreads.for(this);

    batch(() => {
      this.#collection.client.channelUnreads.updateUnderlyingObject(
        this.id,
        "lastMessageId",
        lastMessageId,
      );

      if (channelUnread.messageMentionIds.size) {
        channelUnread.messageMentionIds.clear();
      }

      // The tail is read, so the badge count goes with it. Acking a message
      // that is not the newest leaves the channel unread with a zero count,
      // which renders as the plain dot — never as a stale number.
      this.#collection.client.channelUnreads.updateUnderlyingObject(
        this.id,
        "unreadCount",
        0,
      );

      this.#collection.client.channelUnreads.updateUnderlyingObject(
        this.id,
        "unreadHasAttachments",
        false,
      );
    });

    // Skip request if not needed
    if (skipRequest) return;

    /**
     * Send the actual acknowledgement request
     */
    const performAck = (): void => {
      this.#ackLimit = undefined;
      this.#ackTimeout = undefined;
      this.#ackPending = undefined;
      this.#sendAck(lastMessageId);
    };

    if (skipRateLimiter) return performAck();

    clearTimeout(this.#ackTimeout);
    if (this.#ackLimit && +new Date() > this.#ackLimit) {
      performAck();
    }

    this.#ackPending = lastMessageId;
    this.#ackTimeout = setTimeout(performAck, 1500) as unknown as number;

    if (!this.#ackLimit) {
      this.#ackLimit = +new Date() + 4e3;
    }
  }

  /**
   * For internal use only: records a message this client just authored. The
   * server acks the channel for its author at send, so this mirrors that
   * locally without a request.
   *
   * Everything here only moves forward, so a late or repeated call is a
   * no-op. Unlike {@link ack} it never sends a request and never touches the
   * debounce beyond dropping what the server's self-ack already covers.
   * @param messageId Id of the message this client just sent
   */
  noteOwnMessage(messageId: string): void {
    const client = this.#collection.client;

    batch(() => {
      if ((this.lastMessageId ?? "0").localeCompare(messageId) === -1) {
        this.#collection.updateUnderlyingObject(
          this.id,
          "lastMessageId",
          messageId,
        );
      }

      if (client.options.syncUnreads) {
        client.channelUnreads.acknowledge(this.id, messageId);
      }
    });

    // A debounced ack at or before this message is covered by the server's
    // self-ack; sending it now would be a wasted request.
    if (this.#ackPending && this.#ackPending.localeCompare(messageId) !== 1) {
      clearTimeout(this.#ackTimeout);
      this.#ackTimeout = undefined;
      this.#ackLimit = undefined;
      this.#ackPending = undefined;
    }

    // Retries of an older failed ack must not move the server's pointer back
    // past the self-ack; a newer ack's retry is left alone.
    if ((this.#ackRequested ?? "0").localeCompare(messageId) === -1) {
      this.#ackRequested = messageId;
    }

    this.#manuallyMarked = false;
  }

  /**
   * For internal use only: records an end-to-end encrypted message the E2EE
   * layer decrypted, sent or read back from its local store.
   *
   * The server never sees an encrypted message as a message, so it never
   * moves this channel's last message or unread state for one. This is the
   * only place those move for encrypted traffic. The id is an envelope id
   * the server chose, so one that is not a plausible ULID is dropped before
   * it can break the conversation sort or pin the channel to the top.
   *
   * Every origin moves the last message forward. Then:
   * - `incoming` counts toward the badge when the message sits past the read
   *   pointer, whether or not it moved the last message (a seed from local
   *   history may have got there first). With `reopen`, a closed DM is shown
   *   again, locally and for this session only.
   * - `own` marks the channel read locally, up to the message or to the
   *   padded receipt id if that is later. With `serverAck` and a plausible
   *   receipt id, the padded receipt id is also sent to the server right
   *   away; the server saw the send at that instant, so this tells it
   *   nothing new. Without one, no server ack is sent: the message id may
   *   come from this device's clock, and must never become the server's
   *   pointer.
   * - `restored` only orders the channel.
   *
   * The last message and the read pointer only move forward, so a late or
   * repeated call leaves them alone. The `incoming` count does not: every
   * call past the read pointer adds one, so call it once per decrypted
   * message.
   * @param messageId Id of the encrypted message
   * @param origin Where the message came from
   * @param options Attachments flag, DM reopen, receipt id and server ack
   * @returns Whether the channel's last message moved
   */
  noteEncryptedMessage(
    messageId: string,
    origin: EncryptedMessageOrigin,
    options?: {
      hasAttachments?: boolean;
      reopen?: boolean;
      receiptId?: string;
      serverAck?: boolean;
    },
  ): boolean {
    if (!isPlausibleMessageUlid(messageId)) return false;

    // An envelope id: never reported on the plain message status routes,
    // whatever the adapter says about the conversation
    this.#recordEnvelopeId(messageId);

    const client = this.#collection.client;
    const receiptId =
      options?.receiptId && isPlausibleMessageUlid(options.receiptId)
        ? options.receiptId
        : undefined;

    let moved = false;

    batch(() => {
      if ((this.lastMessageId ?? "0").localeCompare(messageId) === -1) {
        this.#collection.updateUnderlyingObject(
          this.id,
          "lastMessageId",
          messageId,
        );
        moved = true;
      }

      if (origin === "incoming") {
        if (client.options.syncUnreads) {
          const unread = client.channelUnreads.for(this);

          // Only the read pointer decides, never whether the last message
          // moved above.
          if ((unread.lastMessageId ?? "0").localeCompare(messageId) === -1) {
            client.channelUnreads.updateUnderlyingObject(
              this.id,
              "unreadCount",
              Math.min(unread.unreadCount + 1, UNREAD_COUNT_CAP),
            );

            if (options?.hasAttachments && !unread.unreadHasAttachments) {
              client.channelUnreads.updateUnderlyingObject(
                this.id,
                "unreadHasAttachments",
                true,
              );
            }
          }
        }

        if (options?.reopen && this.type === "DirectMessage" && !this.active) {
          this.#collection.updateUnderlyingObject(this.id, "active", true);
        }
      } else if (origin === "own" && client.options.syncUnreads) {
        const padded = receiptId ? encryptedAckId(receiptId) : undefined;
        client.channelUnreads.acknowledge(
          this.id,
          padded && padded.localeCompare(messageId) === 1 ? padded : messageId,
        );
      }
    });

    if (origin === "own" && options?.serverAck && receiptId) {
      const ackId = encryptedAckId(receiptId);

      // A debounced ack at or before this one is covered by it, and firing
      // later it would move the server's pointer back.
      if (this.#ackPending && this.#ackPending.localeCompare(ackId) !== 1) {
        clearTimeout(this.#ackTimeout);
        this.#ackTimeout = undefined;
        this.#ackLimit = undefined;
        this.#ackPending = undefined;
      }

      // The server stores whatever it is sent, so an ack older than one
      // already requested would move its pointer back.
      if ((this.#ackRequested ?? "0").localeCompare(ackId) === -1) {
        this.#sendAck(ackId);
      }
    }

    // Sending reads the channel, so an earlier "mark as unread" no longer
    // holds; left set, it would swallow the next ack while viewing.
    if (origin === "own") {
      this.#manuallyMarked = false;
    }

    return moved;
  }

  /**
   * Delivered and opened reports: each has its own window, retry and
   * forward-only pointers, and the same request and failure handling
   */
  readonly #reports: Record<StatusReportKind, StatusReportState> = {
    delivered: {},
    opened: {},
  };
  /**
   * Ids handed to {@link noteEncryptedMessage}: envelope ids, the only ids
   * that reach `lastMessageId` without the server having sent them as a
   * message. Bounded by {@link ENVELOPE_ID_LIMIT}.
   */
  readonly #envelopeIds = new Set<string>();

  /**
   * Remember an envelope id. Past the limit the LOWEST id goes, not the
   * first added: `lastMessageId` only ever holds the highest, and history
   * read back later adds older ids after newer ones.
   */
  #recordEnvelopeId(id: string): void {
    this.#envelopeIds.add(id);
    if (this.#envelopeIds.size <= ENVELOPE_ID_LIMIT) return;

    let lowest: string | undefined;
    for (const known of this.#envelopeIds) {
      if (lowest === undefined || known < lowest) lowest = known;
    }
    this.#envelopeIds.delete(lowest!);
  }
  /**
   * Newest message of the channel when the user last marked it unread;
   * {@link noteOpened} reports nothing up to here
   */
  #openedHold?: string;

  /**
   * Whether this is a 1:1 direct message whose message status this client
   * may read: the server offers the feature, this session is a user (not a
   * bot) and one of the two recipients, and the channel is not protected.
   */
  #isStatusChannel(): boolean {
    const client = this.#collection.client;
    const self = client.user;
    if (!self || self.bot || !client.messageStatusSupported()) return false;
    if (this.type !== "DirectMessage") return false;

    if (!this.recipientIds.has(self.id) || !this.#statusPeerId()) return false;

    return !client.isProtectedChannel(this.id);
  }

  /** The other recipient of this direct message, if there is one */
  #statusPeerId(): string | undefined {
    const self = this.#collection.client.user?.id;
    return [...this.recipientIds].find((id) => id !== self);
  }

  /**
   * Whether this client may report delivered and opened in this direct
   * message: it is one whose status this client may read, the session user
   * has message status on, the conversation is plain (with an E2EE adapter,
   * only when its `isPlainConversation` answers exactly `true`), status is
   * not known to be off here, and the other person is not a bot and not
   * blocked either way.
   * @internal
   */
  canReportStatus(): boolean {
    const client = this.#collection.client;
    if (!this.#isStatusChannel()) return false;
    if (client.user?.messageStatusSetting !== true) return false;
    if (!this.#adapterSaysPlain()) return false;
    if (client.channelStatus.get(this.id)?.enabled === false) return false;

    const peer = client.users.get(this.#statusPeerId()!);
    if (peer?.bot) return false;
    return (
      peer?.relationship !== "Blocked" && peer?.relationship !== "BlockedOther"
    );
  }

  /**
   * No adapter: plain. With one: only its exact `true`; a missing method,
   * any other answer or a throw is not plain.
   */
  #adapterSaysPlain(): boolean {
    const e2ee = this.#collection.client.e2ee;
    if (!e2ee) return true;
    try {
      return e2ee.isPlainConversation?.(this.id) === true;
    } catch {
      return false;
    }
  }

  /**
   * Whether `messageId` may be reported delivered here now: see
   * {@link canReportStatus}, and the id is shaped like a message id, is not
   * an end-to-end encrypted row, and is not a cached message of the session
   * user's own or of another channel. Checked when the report is made and
   * again right before each request.
   */
  #mayReportDelivered(messageId: string): boolean {
    if (!this.canReportStatus() || !isStatusPointer(messageId)) return false;

    const client = this.#collection.client;
    if (client.e2ee?.isEncryptedMessage(messageId) === true) return false;
    if (this.#envelopeIds.has(messageId)) return false;

    if (client.messages.has(messageId)) {
      const row = client.messages.getUnderlyingObject(messageId);
      if (row.channelId !== this.id || row.authorId === client.user?.id) {
        return false;
      }
    }

    return true;
  }

  /**
   * Whether `messageId` may be reported opened here now: see
   * {@link canReportStatus}, and the id is shaped like a message id, is not
   * an end-to-end encrypted row or a recorded envelope id, and is past the
   * newest message when the channel was last marked unread. Checked when
   * the report is made and again right before each request.
   */
  #mayReportOpened(messageId: string): boolean {
    if (!this.canReportStatus() || !isStatusPointer(messageId)) return false;

    if (this.#collection.client.e2ee?.isEncryptedMessage(messageId) === true) {
      return false;
    }
    // A seeded envelope id, even with an adapter that calls this plain
    if (this.#envelopeIds.has(messageId)) return false;

    // "Mark as unread" holds until a newer message arrives
    return this.#openedHold === undefined || messageId > this.#openedHold;
  }

  /**
   * Whether `messageId` may be sent as a `kind` report here now
   * @param kind Which report
   * @param messageId Pointer to report
   */
  #mayReport(kind: StatusReportKind, messageId: string): boolean {
    return kind === "delivered"
      ? this.#mayReportDelivered(messageId)
      : this.#mayReportOpened(messageId);
  }

  /**
   * Drop every delivered and opened report still waiting on its window or
   * a retry. Called for every channel by {@link Client.stopMessageStatus}.
   * @internal
   */
  cancelStatusReports(): void {
    for (const report of Object.values(this.#reports)) {
      clearTimeout(report.timeout);
      clearTimeout(report.retry);
      report.timeout = undefined;
      report.retry = undefined;
      report.pending = undefined;
    }
  }

  /**
   * Fetch this direct message's message status into
   * `client.channelStatus`: whether it is on between the two people and,
   * while it is, how far the other person's apps received and opened it.
   * Merged like a `ChannelStatus` event (pointers forward only).
   *
   * Does nothing, and sends nothing, unless the server offers message
   * status and this is a 1:1 direct message of this user that is not
   * protected. Rejects with the parsed API error body, or an `Error` for a
   * reply that is not a status; the stored status is left as it was then.
   * A `FeatureDisabled` answer for message status also turns it off for the
   * rest of the session. A reply is dropped when a `ChannelStatus` event or
   * a clear changed this channel's status while the request ran: that
   * change is newer than the reply.
   * @requires `DirectMessage`
   */
  async fetchStatus(): Promise<void> {
    if (!untrack(() => this.#isStatusChannel())) return;

    const client = this.#collection.client;

    // With the session user's own setting off the answer is off: nothing
    // to ask the server (counted, so a read already in flight is dropped)
    if (client.user?.messageStatusSetting !== true) {
      client.applyChannelStatusEvent(this.id, { enabled: false });
      return;
    }

    const changes = client.channelStatusChanges(this.id);

    let reply: ChannelStatusReply | null;
    try {
      // `apiReq`, not the typed client: the route is newer than stoat-api
      reply = (await this.#collection.apiReq(
        "GET",
        `/channels/${this.id}/status`,
      )) as ChannelStatusReply | null;
    } catch (error) {
      if (isMessageStatusDisabledError(error)) client.disableMessageStatus();
      throw error;
    }

    if (typeof reply?.enabled !== "boolean") {
      throw new Error("Unexpected reply from /channels/:id/status");
    }

    if (client.channelStatusChanges(this.id) !== changes) return;
    // Turned off (or stopped) while it ran: nothing is stored any more
    if (!untrack(() => client.messageStatusSupported())) return;

    client.setChannelStatus(this.id, {
      enabled: reply.enabled,
      deliveredTo: isStatusPointer(reply.delivered_to)
        ? reply.delivered_to
        : undefined,
      openedTo: isStatusPointer(reply.opened_to) ? reply.opened_to : undefined,
    });
  }

  /**
   * Report that this device received the other person's messages in this
   * direct message up to `messageId`, for their delivered marks.
   *
   * Reports wait 1.5 s from the FIRST one (later reports do not push the
   * window back), and every report made in that window is merged into one
   * request for the newest id; a waiting report is also sent by
   * {@link flushAck}. Never reports an id at or before one already reported.
   *
   * Sends nothing unless {@link canReportStatus} holds and the message is
   * not an end-to-end encrypted row or a cached message of the session
   * user's own; all of it is checked again right before the request. The
   * server bounds the id and stores nothing while status is off between the
   * two. A failed request is retried twice (after 2 s, then 4 s) unless the
   * server refused it (4xx) or a newer report went out; `FeatureDisabled`
   * turns message status off for the session.
   * @param messageId Id of the newest message received
   * @param delayMs How long the window waits (internal: the Ready pass
   * staggers its reports)
   * @requires `DirectMessage`
   */
  noteDelivered(messageId: string, delayMs = 1500): void {
    untrack(() => {
      if (!this.#mayReportDelivered(messageId)) return;
      this.#noteReport("delivered", messageId, delayMs);
    });
  }

  /**
   * Queue a `kind` report for `messageId`, already checked by the caller:
   * merged into the window, forward only
   * @param kind Which report
   * @param messageId Pointer to report
   * @param delayMs How long the window waits
   */
  #noteReport(
    kind: StatusReportKind,
    messageId: string,
    delayMs: number,
  ): void {
    const report = this.#reports[kind];

    // Forward only, against what waits and what was already sent
    for (const known of [report.pending, report.requested]) {
      if (known !== undefined && messageId <= known) return;
    }

    report.pending = messageId;
    if (report.timeout === undefined) {
      report.timeout = setTimeout(() => this.#sendReport(kind, false), delayMs);
    }
  }

  /**
   * Send the waiting `kind` report
   * @param kind Which report
   * @param keepalive Send in a way that survives the page going away
   */
  #sendReport(kind: StatusReportKind, keepalive: boolean): void {
    const report = this.#reports[kind];
    clearTimeout(report.timeout);
    report.timeout = undefined;
    const messageId = report.pending;
    report.pending = undefined;

    if (messageId) {
      void this.#putReport(kind, messageId, report.requested, 0, keepalive);
    }
  }

  /**
   * Send one `kind` request (`PUT /channels/:c/<kind>/:m`, no body),
   * retrying a failed attempt twice
   * @param kind Which report
   * @param messageId Id to report
   * @param previous What was reported before, restored when this one fails
   * @param attempt Zero-based attempt counter
   * @param keepalive Send in a way that survives the page going away
   */
  async #putReport(
    kind: StatusReportKind,
    messageId: string,
    previous: string | undefined,
    attempt: number,
    keepalive: boolean,
  ): Promise<void> {
    const report = this.#reports[kind];

    // A retry has fired, so its handle is spent. A first attempt keeps the
    // handle of an older report's retry still waiting, so a logout can
    // still clear it (that retry skips itself below anyway)
    if (attempt > 0) report.retry = undefined;

    // A retry is skipped once a newer report went out
    if (attempt > 0 && report.requested !== messageId) return;

    // The feature, the setting, the conversation or the row may have changed
    // while the report waited
    if (!untrack(() => this.#mayReport(kind, messageId))) {
      if (report.requested === messageId) report.requested = previous;
      return;
    }

    const client = this.#collection.client;
    report.requested = messageId;

    let retry = true;
    try {
      // Raw fetch: the routes are newer than stoat-api
      const url = `${client.options.baseURL}/channels/${this.id}/${kind}/${messageId}`;
      const response = await fetch(url, {
        method: "PUT",
        headers: client.api.auth,
        keepalive,
      });
      if (response.ok) return;

      // The server refused it: sending it again changes nothing
      retry = response.status >= 500;
      const body = await response.json().catch(() => undefined);
      if (isMessageStatusDisabledError(body)) client.disableMessageStatus();
    } catch {
      // Network failure: retried below
    }

    if (report.requested !== messageId) return;

    if (retry && attempt < 2) {
      clearTimeout(report.retry);
      report.retry = setTimeout(
        () =>
          void this.#putReport(kind, messageId, previous, attempt + 1, false),
        2000 * (attempt + 1),
      );
      return;
    }

    // Let a later report of the same id go out again
    report.requested = previous;
    console.warn(`[stoat.js] ${kind} for ${this.id} failed`);
  }

  /**
   * The session user has this direct message open (shown, scrolled to the
   * end, window focused and visible, app not locked): report its newest
   * message opened, `PUT /channels/:c/opened/:m`, for the other person's
   * opened marks (the server lifts the delivered pointer with it). Runs for
   * a muted direct message as well.
   *
   * It never acks: the read pointer and the unread state are the ack's
   * alone, and the ack tells the other person nothing. So it neither clears
   * nor undoes a "mark as unread"; that mark still holds it back until a
   * newer message arrives (the person said they have not read it).
   *
   * Does nothing, and sends nothing, unless {@link canReportStatus} holds
   * (so never with an E2EE adapter that does not answer exactly `true` to
   * `isPlainConversation`: the newest id may then be an envelope id), and
   * the newest message is not an end-to-end encrypted row or a recorded
   * envelope id and is past the last "mark as unread". Batched, forward
   * only, re-checked, retried and flushed exactly like {@link noteDelivered}
   * (1.5 s window, `flushAck` with keepalive, `FeatureDisabled` turns message
   * status off for the session). Forward only against what this channel
   * already reported opened, NOT the read pointer: the ordinary read path
   * usually acks first.
   *
   * `upTo` bounds the report to the newest message actually seen, so one
   * that arrived after the view last looked is not reported opened: a
   * well-formed bound is reported, clamped to the newest message. A bound
   * that is not shaped like a message id reports nothing for this call (it
   * never falls back to the newest message; a report already waiting from
   * an earlier call is left as it was). Within one window the report is
   * never past the last bound given: a waiting report beyond it is pulled
   * back to it, or dropped when that is not newer than what was sent.
   * Without `upTo` the newest message is reported, as before.
   * @param upTo Newest message id actually on screen
   * @requires `DirectMessage`
   */
  noteOpened(upTo?: string): void {
    untrack(() => {
      const last = this.lastMessageId;
      if (!last || !isStatusPointer(last)) return;

      // Fail closed: a malformed bound never becomes the newest message
      if (upTo !== undefined && !isStatusPointer(upTo)) return;
      const id = upTo !== undefined && upTo < last ? upTo : last;

      // Never past the last bound: a waiting report beyond it is pulled back
      const report = this.#reports.opened;
      if (report.pending !== undefined && report.pending > id) {
        report.pending = undefined;
      }

      if (!this.#mayReportOpened(id)) return;
      this.#noteReport("opened", id, 1500);
    });
  }

  /**
   * Set role permissions
   * @param role_id Role Id, set to 'default' to affect all users
   * @param permissions Permission value
   * @requires `Group`, `TextChannel`
   */
  async setPermissions(
    role_id = "default",
    permissions: Override | number,
  ): Promise<APIChannel> {
    return await this.#collection.client.api.put(
      `/channels/${this.id as ""}/permissions/${role_id as ""}`,
      { permissions: permissions as never },
    );
  }

  /**
   * Get slowmode value for the channel
   */
  get slowmode(): number {
    return this.#collection.getUnderlyingObject(this.id).slowmode ?? 0;
  }

  /**
   * Whether the server reports this channel as a Protected channel (one-way
   * once seen). Use `client.isProtectedChannel(id)` for decisions: it also
   * honours this device's pins.
   */
  get isProtected(): boolean {
    return this.#collection.getUnderlyingObject(this.id).protected === true;
  }

  /**
   * Whether the server reports this voice channel as one without a text chat
   * of its own.
   */
  get noText(): boolean {
    return this.#collection.getUnderlyingObject(this.id).noText === true;
  }

  /**
   * Whether this channel is in a server this device holds as Protected
   * (`Client.isInPinnedServer`), voice channels included. Reactive. Says
   * nothing about whether the channel is encrypted; that is
   * `client.isProtectedChannel(id)`.
   */
  get inPinnedServer(): boolean {
    return this.#collection.client.isInPinnedServer(this.id);
  }

  /**
   * Whether nothing readable may be sent here although the channel isn't a
   * known protected one: it is in a server this device holds as Protected.
   * Reactive.
   */
  get refusesPlaintext(): boolean {
    return (
      this.inPinnedServer &&
      !this.#collection.client.isProtectedChannel(this.id)
    );
  }

  /**
   * What the server reports about this protected channel's pre-protect
   * history (S4): the boundary message id and the wipe state. Absent on
   * any other channel and on a channel protected while empty.
   *
   * Informational (wipe progress, the deleted-row count). Never decide a
   * row's rendering from it: the boundary that counts is the one native
   * verified.
   */
  get protectedHistory(): ChannelProtectedHistory | undefined {
    return this.#collection.getUnderlyingObject(this.id).protectedHistory;
  }

  /**
   * Whether the server marks this group encrypted-only: it refuses plain
   * writes here and only admits members with encryption set up. Groups
   * only, and one-way once seen.
   */
  get e2eeOnly(): boolean {
    return (
      this.type === "Group" &&
      this.#collection.getUnderlyingObject(this.id).e2eeOnly === true
    );
  }

  /**
   * Whether this is a server text channel flagged as an announcement channel
   * (other servers' channels can follow it, and its messages can be
   * published / crossposted).
   */
  get isAnnouncement(): boolean {
    return (
      this.type === "TextChannel" &&
      this.#collection.getUnderlyingObject(this.id).announcement
    );
  }

  /**
   * Follow this announcement channel from a target channel in another server.
   * @param serverId Id of the server that owns the target channel
   * @param channelId Id of the target (follower) channel
   * @requires `ViewChannel` here, `ManageWebhooks` on the target
   * @returns The created follow
   */
  async follow(
    serverId: string,
    channelId: string,
  ): Promise<ChannelFollowData> {
    this.#assertNotProtected();
    // Crossposts would carry plaintext into the target too (design 7.4)
    if (this.#collection.client.isProtectedChannel(channelId)) {
      throw new ProtectedChannelUnavailable();
    }
    this.#guardPlainWrite("follow");
    this.#collection.client.guardPlainServerWrite(serverId, "follow");
    this.#collection.client.guardPlainWrite(channelId, "follow");
    return (await this.#collection.apiReq(
      "POST",
      `/channels/${this.id}/follow`,
      {
        body: {
          server: serverId,
          channel: channelId,
        },
      },
    )) as ChannelFollowData;
  }

  /**
   * Sever a follow of this announcement channel.
   * @param followId Id of the follow to remove
   * @requires `ManageChannel` here OR `ManageWebhooks` on the target
   */
  async unfollow(followId: string): Promise<void> {
    await this.#collection.apiReq(
      "DELETE",
      `/channels/${this.id}/follow/${followId}`,
    );
  }

  /**
   * Fetch the follows hanging off this announcement channel.
   * @requires `ManageChannel`
   */
  async fetchFollowers(): Promise<ChannelFollowData[]> {
    return (await this.#collection.apiReq(
      "GET",
      `/channels/${this.id}/followers`,
    )) as ChannelFollowData[];
  }

  /**
   * Publish (crosspost) a message from this announcement channel into every
   * follower channel.
   * @param messageId Id of the message to publish
   * @requires `SendMessage` (+ `ManageMessages` for others' messages)
   */
  async crosspostMessage(messageId: string): Promise<void> {
    this.#assertNotProtected();
    this.#guardPlainWrite("crosspost");
    await this.#collection.apiReq(
      "POST",
      `/channels/${this.id}/messages/${messageId}/crosspost`,
    );
  }

  /**
   * Join a call
   * @param node Target node
   * @param forceDisconnect Whether to disconnect existing call
   * @param recipients Ring targets
   * @param deviceId E2EE device id — when present the server mints a
   *   device-qualified LiveKit identity `{user_id}:{device_id}` so per-device
   *   MLS frame keys map injectively (media E2EE, slice 6.1/6.4). Omit for
   *   web / non-E2EE calls (identity stays the bare user id).
   * @param rejoin True only for an automatic rejoin after an involuntary drop
   *   (never for a user-initiated join). The server then refuses with
   *   `AlreadyConnected` instead of force-disconnecting a live seat in another
   *   channel, so a stale sibling's rejoin cannot kick a seat that was moved
   *   meanwhile. Omitted or false sends no `rejoin` key (today's behavior).
   * @param opts Ring signals. A key is sent only when its value is exactly
   *   `true`. False or omitted sends no key, so a join without `opts` has the
   *   same body as before.
   * @param opts.answer This join is the user pressing Answer on a ring. The
   *   server refuses with `CallEnded` instead of starting a new call when
   *   nobody else is in it. It must only be sent by an Answer action, never by
   *   an automatic rejoin: when `rejoin` is true the key is not sent at all.
   * @param opts.video The caller pressed the video button. Only a hint shown
   *   on the callee's ring, it grants nothing.
   * @param opts.voiceModeLevel What this app knows about voice channel
   *   encryption modes, sent as `voice_mode_level`. Only a positive integer
   *   is sent. The server admits an app to an Encrypted only voice channel
   *   only at level 2 or above.
   * @returns LiveKit URL and Token. For a server voice channel whose
   *   encryption mode is not Automatic the answer also carries `e2ee_mode`
   *   (`"Open"` or `"EncryptedOnly"`), which stoat-api's type does not name.
   * @throws The raw response body as a string, such as
   *   `'{"type":"CallEnded"}'`, when the server refuses. It is not parsed:
   *   read its `type` after `JSON.parse`, never as `error.type`.
   */
  async joinCall(
    node?: string,
    forceDisconnect = true,
    recipients?: (User | string)[],
    deviceId?: string,
    rejoin?: boolean,
    opts?: { answer?: boolean; video?: boolean; voiceModeLevel?: number },
  ) {
    const body = {
      node,
      recipients: recipients?.map((entry) =>
        typeof entry === "string" ? entry : entry.id,
      ),
      force_disconnect: forceDisconnect,
    };
    return await this.#collection.client.api.post(
      `/channels/${this.id as ""}/join_call`,
      // `device_id`, `rejoin`, `answer`, `video` and `voice_mode_level` are
      // carried at runtime by
      // the generic body mapper for this known route; stoat-api 0.13.5's
      // `DataJoinCall` type predates all four fields, so cast back to the
      // pre-field body type to satisfy the compiler.
      {
        ...(deviceId ? { ...body, device_id: deviceId } : body),
        ...(rejoin ? { rejoin: true } : {}),
        // An automatic rejoin is never an Answer, whatever the caller kept
        // in its options.
        ...(opts?.answer === true && !rejoin ? { answer: true } : {}),
        ...(opts?.video === true ? { video: true } : {}),
        ...(typeof opts?.voiceModeLevel === "number" &&
        Number.isInteger(opts.voiceModeLevel) &&
        opts.voiceModeLevel > 0
          ? { voice_mode_level: opts.voiceModeLevel }
          : {}),
      } as typeof body,
    );
  }

  /**
   * Decline a ringing call in this DM or group. The server ignores it
   * (`NoEffect`) when the ring is over, when you are the caller, or when you
   * are already in the call.
   * @throws The server's typed error object, such as `{ type: "NoEffect" }`
   *   when there was nothing to decline, or the raw response text when the
   *   body is not JSON. `NoEffect` means the ring is already over, so a
   *   caller can treat it as a finished decline.
   */
  async declineCall(): Promise<void> {
    // `apiReq`, not the typed client: `decline_call` is absent from stoat-api
    // 0.13.5's route table.
    await this.#collection.apiReq("PUT", `/channels/${this.id}/decline_call`);
  }

  /**
   * Mint a token for this device's native SCREEN LEG — a second, publish-only
   * LiveKit participant at identity `{user_id}:{device_id}:screen`.
   *
   * Android has no way to screen-share from the WebView: no web runtime on the
   * platform exposes `getDisplayMedia`, and a native MediaProjection capture
   * cannot be handed to the WebView's sealed WebRTC stack as a track. Rejoining
   * under the SAME identity is not an option either — LiveKit evicts the
   * earlier connection, so the call itself would drop. Hence a separate
   * participant, published by the native plugin.
   *
   * The caller must already be in the call. The leg's identity is derived from
   * the LIVE primary mapping server-side, never from `deviceId`: the claim only
   * proves which device is asking, and the server refuses unless that device is
   * the one currently holding the call (plan §2.1 step 6 / §0-R.2 — otherwise a
   * phone that is NOT in the call could mint a leg under the user's desktop
   * identity and take every viewer's call to mixed).
   *
   * @param deviceId E2EE device id of the calling device. Omit only when the
   *   primary joined without one (a bare, non-E2EE identity), which yields the
   *   three-segment `{user_id}::screen`.
   * @returns LiveKit URL and Token for the leg
   * @throws `FeatureDisabled` while the operator flag is dark, `IsBot`,
   *   `NotAVoiceChannel`, `NotInVoiceChannel`, `FailedValidation` (the device
   *   is unregistered, or is not the one in the call), `VideoCallFull`
   */
  async joinScreenLeg(deviceId?: string): Promise<VoiceTokenResponse> {
    // `apiReq`, NOT the typed client: `screen_leg` is absent from stoat-api
    // 0.13.5's route table, and its generic body mapper drops the body of an
    // unknown route SILENTLY — the request would arrive with no `device_id`
    // and be refused as a mismatched device, with nothing in the error to say
    // why. Same reason as the thread and announcement routes above.
    return (await this.#collection.apiReq(
      "POST",
      `/channels/${this.id}/screen_leg`,
      { body: { device_id: deviceId } },
    )) as VoiceTokenResponse;
  }

  /**
   * Trigger a server soundboard sound in this voice channel. Carries no
   * audio — the server fans a `SoundboardSound` event to everyone in the
   * call, who each play the clip locally. Requires being in the call and
   * holding `UseSoundboard`. Raw fetch: the route is not in stoat-api's
   * generated tables (mirrors the sticker/roll pattern), and it takes no
   * body so the typed client's body-drop quirk is moot.
   *
   * A short client-side throttle per (channel, sound) avoids hammering the
   * server rate-limit bucket from a mashed picker button — the server bucket
   * is the real enforcement.
   * @param soundId Soundboard sound id
   */
  async triggerSound(soundId: string): Promise<void> {
    const key = `${this.id}:${soundId}`;
    const now = Date.now();
    const last = soundboardThrottle.get(key) ?? 0;
    if (now - last < 400) return;
    soundboardThrottle.set(key, now);

    const client = this.#collection.client;
    const [headerKey, headerValue] = client.authenticationHeader;
    await fetch(
      `${client.options.baseURL}/channels/${this.id}/soundboard/${soundId}`,
      {
        method: "POST",
        headers: { [headerKey]: headerValue },
      },
    );
  }

  /**
   * Relay one finalized live caption to the other participants of this call.
   * The server validates (participant + `Connect`/`Speak`), fans a
   * `CallCaption` event to the call's members, and stores nothing.
   *
   * This exists because captions CANNOT ride a LiveKit data channel here: the
   * voice token is minted `can_publish_data: false`, so the SFU silently drops
   * every packet a speaker publishes.
   *
   * Raw fetch, NOT the typed client: this route is absent from stoat-api's
   * generated tables and the typed client sends `{}` for routes it does not
   * know — which would drop the body and post an empty caption.
   *
   * @param text Finalized transcript in the speaker's own language
   * @param lang BCP-47 language the speaker was recognized in
   */
  async sendCaption(text: string, lang: string): Promise<void> {
    // A protected channel can never host a call (voice join refuses, design
    // 7.4), so this only backstops a plaintext transcript
    this.#assertNotProtected();
    // The transcript is relayed in plain text to the call's members
    this.#guardPlainWrite("captions");
    const client = this.#collection.client;
    const [headerKey, headerValue] = client.authenticationHeader;
    await fetch(`${client.options.baseURL}/channels/${this.id}/captions`, {
      method: "POST",
      headers: {
        [headerKey]: headerValue,
        "content-type": "application/json",
      },
      body: JSON.stringify({ text, lang }),
    });
  }

  /**
   * Relay a batch of annotation strokes onto a screen-sharer's surface.
   * The server stamps the annotator from the session, validates the target
   * is a live screen-sharer here, and REFUSES (403) unless the target's
   * draw-consent allowlist names this user — consent is server-enforced,
   * never a client toggle. Stroke points are fixed-point integers 0..=10000
   * over the surface's unit square; color/width are palette and class
   * INDEXES. Raw fetch for the `sendCaption` reason (the typed client
   * would drop the body on an unknown route).
   *
   * @returns response.ok — false signals the send was refused (e.g. consent
   * revoked mid-draw), so the capture surface can stop cleanly. Also false,
   * with no request made, when the plain-write guard refuses: the strokes
   * are readable by the server.
   */
  async sendAnnotation(
    targetId: string,
    strokes: { points: number[]; color: number; width: number }[],
    seq: number,
  ): Promise<boolean> {
    if (!this.#plainWriteAllowed("annotation")) return false;
    const client = this.#collection.client;
    const [headerKey, headerValue] = client.authenticationHeader;
    const response = await fetch(
      `${client.options.baseURL}/channels/${this.id}/annotations`,
      {
        method: "POST",
        headers: {
          [headerKey]: headerValue,
          "content-type": "application/json",
        },
        body: JSON.stringify({ target: targetId, strokes, seq }),
      },
    );
    return response.ok;
  }

  /**
   * Let one named call participant draw on MY shared screen (the caller
   * must be publishing screen video). Off by default; each grant names
   * exactly one person. The server fans a `CallAnnotationConsent` event
   * with the complete new allowlist.
   */
  async allowAnnotator(userId: string): Promise<boolean> {
    const client = this.#collection.client;
    const [headerKey, headerValue] = client.authenticationHeader;
    const response = await fetch(
      `${client.options.baseURL}/channels/${this.id}/annotations/allow`,
      {
        method: "PUT",
        headers: {
          [headerKey]: headerValue,
          "content-type": "application/json",
        },
        body: JSON.stringify({ user: userId }),
      },
    );
    return response.ok;
  }

  /**
   * The ONE-ACTION revoke: clear my entire draw allowlist at once. This —
   * not the stroke fade — is the backstop against a live phishing overlay,
   * and it works whether or not I am still sharing.
   */
  async revokeAnnotators(): Promise<boolean> {
    const client = this.#collection.client;
    const [headerKey, headerValue] = client.authenticationHeader;
    const response = await fetch(
      `${client.options.baseURL}/channels/${this.id}/annotations/allow`,
      {
        method: "DELETE",
        headers: { [headerKey]: headerValue },
      },
    );
    return response.ok;
  }

  /**
   * Fetch the call's current draw-consent state (sharers with a non-empty
   * allowlist) — lets a late joiner render the draw affordance without
   * having seen the consent events.
   */
  async fetchAnnotationConsent(): Promise<
    { sharer_id: string; allowed: string[] }[]
  > {
    const client = this.#collection.client;
    const [headerKey, headerValue] = client.authenticationHeader;
    const response = await fetch(
      `${client.options.baseURL}/channels/${this.id}/annotations/allow`,
      {
        method: "GET",
        headers: { [headerKey]: headerValue },
      },
    );
    if (!response.ok) return [];
    const body = (await response.json()) as {
      sharers?: { sharer_id: string; allowed: string[] }[];
    };
    return Array.isArray(body.sharers) ? body.sharers : [];
  }

  /**
   * Watch together (synced playback in this voice call). Sloga carries
   * ONLY the control state — item, position, playing, host — over these
   * routes and private events; the media itself is fetched by each viewer
   * from the provider (YouTube embed, their own Jellyfin) on their own
   * machine. Raw `fetch`, NOT the typed client: these routes are absent
   * from stoat-api's tables and the typed client drops unknown bodies.
   *
   * All four return the same shape so the store can derive its clock
   * offset from `server_now` + the local send/receive timestamps.
   */
  async #watchRequest(
    method: "GET" | "POST" | "PATCH" | "DELETE" | "PUT",
    body?: unknown,
    suffix = "",
  ): Promise<WatchResult> {
    const client = this.#collection.client;
    const [headerKey, headerValue] = client.authenticationHeader;
    const sentAt = Date.now();
    let response: Response;
    try {
      response = await fetch(`${client.options.baseURL}/channels/${this.id}/watch${suffix}`, {
        method,
        headers: {
          [headerKey]: headerValue,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch {
      return { ok: false, status: 0, error: "NetworkError" };
    }
    const receivedAt = Date.now();
    if (!response.ok) {
      let error = `HTTP ${response.status}`;
      try {
        const e = (await response.json()) as { type?: string };
        if (e?.type) error = e.type;
      } catch {
        /* no body */
      }
      return { ok: false, status: response.status, error };
    }
    if (response.status === 204) {
      // DELETE — no session comes back; callers only check `ok`.
      return {
        ok: true,
        body: undefined as unknown as WatchSessionResponse,
        sentAt,
        receivedAt,
      };
    }
    return {
      ok: true,
      body: (await response.json()) as WatchSessionResponse,
      sentAt,
      receivedAt,
    };
  }

  /**
   * Start a watch-together session with the caller as host (paused at 0).
   * When the plain-write guard refuses (the media reference reaches the
   * server in plain text) no request is made and the result is
   * `ok: false` with error `EncryptionRequired`. Never rejects.
   */
  async startWatch(media: WatchMediaData): Promise<WatchResult> {
    if (!this.#plainWriteAllowed("watch")) return WATCH_REFUSED;
    return this.#watchRequest("POST", { media });
  }

  /**
   * Host control write and heartbeat: the FULL host-owned state. A write
   * that names new media is refused like `startWatch`; in a Protected
   * server every write is.
   */
  async updateWatch(data: DataWatchUpdate): Promise<WatchResult> {
    if (
      (data.media !== undefined || this.inPinnedServer) &&
      !this.#plainWriteAllowed("watch")
    ) {
      return WATCH_REFUSED;
    }
    return this.#watchRequest("PATCH", data);
  }

  /**
   * Whether the plain-write checks let a write through, for methods whose
   * result says that a write was refused.
   */
  #plainWriteAllowed(kind: GuardedWriteKind): boolean {
    try {
      this.#guardPlainWrite(kind);
      return true;
    } catch {
      return false;
    }
  }

  /** End the session (host or channel manager). Idempotent. */
  endWatch(): Promise<WatchResult> {
    return this.#watchRequest("DELETE");
  }

  /** Current session, for late joiners / reconnects. 404 → `ok: false`. */
  fetchWatch(): Promise<WatchResult> {
    return this.#watchRequest("GET");
  }

  /**
   * Hand the watch session to a new host (host or channel manager). The
   * target must be in the call and, in server channels, hold
   * `UseWatchTogether`. NOTE: unlike the session GET, a `NotInVoiceChannel`
   * here refers to the TARGET and is a real refusal — callers must not
   * apply the self-join retry-once rule to it.
   */
  watchHost(user: string): Promise<WatchResult> {
    return this.#watchRequest("PUT", { user }, "/host");
  }

  /**
   * Set or clear the caller's `watching` roster flag — "this client has the
   * channel's watch session attached". A bare boolean on the channel topic
   * (the `recording`/`screensharing` visibility class); what is being
   * watched stays on the private watch fan-out. The server refuses `true`
   * while the channel has no session and clears the flag for everyone when
   * the session ends, so callers treat this as best-effort advisory state.
   *
   * Raw fetch for the `announceRcCapable` reason: routes absent from
   * stoat-api's generated tables get their body replaced with `{}`.
   */
  async setWatching(watching: boolean): Promise<void> {
    const client = this.#collection.client;
    const [headerKey, headerValue] = client.authenticationHeader;
    await fetch(`${client.options.baseURL}/channels/${this.id}/watching`, {
      method: "PUT",
      headers: {
        [headerKey]: headerValue,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ watching }),
    });
  }

  /**
   * Announce that this client can RECEIVE remote control in this call
   * (pass-the-controller capability beacon). Marks the caller's voice state
   * `rc_capable` for the channel — advisory routing for rotation-queue UIs,
   * verified by nothing and granting nothing. Idempotent; the flag clears
   * with the voice state on leaving the call. Fire once after connecting,
   * and only when the native layer actually reports control support.
   *
   * Raw fetch, NOT the typed client, for the `sendCaption` reason: routes
   * absent from stoat-api's generated tables get their body replaced with
   * `{}` (harmless here, but the throw-on-4xx behavior differs too).
   */
  async announceRcCapable(): Promise<void> {
    const client = this.#collection.client;
    const [headerKey, headerValue] = client.authenticationHeader;
    await fetch(`${client.options.baseURL}/channels/${this.id}/rc_capable`, {
      method: "PUT",
      headers: { [headerKey]: headerValue },
    });
  }

  /**
   * Ask a participant who is streaming in this call for a control turn
   * ("ask for a turn"). The server stamps the asker's identity, validates
   * (both live participants, `Connect`, the sharer publishing screen video)
   * and relays a private `CallControlRequest` event to the sharer — a
   * suggestion for their rotation queue, nothing more.
   *
   * Rate-limited server-side (`control_request` bucket): callers should
   * disable their "ask" affordance after one send rather than retry.
   *
   * Raw fetch, NOT the typed client: this route is absent from stoat-api's
   * generated tables and the typed client sends `{}` for routes it does not
   * know — which would drop the sharer id and 400.
   *
   * @param sharerId User id of the streaming participant being asked
   * @returns The response status: callers distinguish 429 (asked too often)
   */
  async requestControlTurn(sharerId: string): Promise<number> {
    const client = this.#collection.client;
    const [headerKey, headerValue] = client.authenticationHeader;
    const response = await fetch(
      `${client.options.baseURL}/channels/${this.id}/control/request`,
      {
        method: "POST",
        headers: {
          [headerKey]: headerValue,
          "content-type": "application/json",
        },
        body: JSON.stringify({ sharer: sharerId }),
      },
    );
    return response.status;
  }

  /**
   * Start typing in this channel
   * @requires `DirectMessage`, `Group`, `TextChannel`
   */
  startTyping(): void {
    this.#collection.client.events.send({
      type: "BeginTyping",
      channel: this.id,
    });
  }

  /**
   * Stop typing in this channel
   * @requires `DirectMessage`, `Group`, `TextChannel`
   */
  stopTyping(): void {
    this.#collection.client.events.send({
      type: "EndTyping",
      channel: this.id,
    });
  }
}
