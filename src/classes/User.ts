import { batch } from "solid-js";

import type {
  User as APIUser,
  DataChangeUsername,
  DataEditUser,
  Presence,
} from "stoat-api";
import { decodeTime } from "ulid";

import type { UserCollection } from "../collections/UserCollection.js";
import { hydrate } from "../hydration/index.js";
import type { UserConnection } from "../hydration/user.js";
import { U32_MAX, UserPermission } from "../permissions/definitions.js";
import type {
  DataEditUserExt,
  NameStyle,
  UserCipher,
  UserPerks,
} from "../types/perks.js";

import type { Channel } from "./Channel.js";
import type { File } from "./File.js";
import { UserProfile } from "./UserProfile.js";

/**
 * User Class
 */
export class User {
  readonly #collection: UserCollection;
  readonly id: string;

  /**
   * Construct User
   * @param collection Collection
   * @param id Id
   */
  constructor(collection: UserCollection, id: string) {
    this.#collection = collection;
    this.id = id;
  }

  /**
   * Write to string as a user mention
   * @returns Formatted String
   */
  toString(): string {
    return `<@${this.id}>`;
  }

  /**
   * Whether this object exists
   */
  get $exists(): boolean {
    return !!this.#collection.getUnderlyingObject(this.id).id;
  }

  /**
   * Time when this user created their account
   */
  get createdAt(): Date {
    return new Date(decodeTime(this.id));
  }

  /**
   * Username
   */
  get username(): string {
    return this.#collection.getUnderlyingObject(this.id).username;
  }

  /**
   * Discriminator
   */
  get discriminator(): string {
    return this.#collection.getUnderlyingObject(this.id).discriminator;
  }

  /**
   * Display Name
   */
  get displayName(): string {
    return (
      this.#collection.getUnderlyingObject(this.id).displayName ??
      this.#collection.getUnderlyingObject(this.id).username
    );
  }

  /**
   * Avatar
   */
  get avatar(): File | undefined {
    return this.#collection.getUnderlyingObject(this.id).avatar;
  }

  /**
   * Badges
   */
  get badges(): number {
    return this.#collection.getUnderlyingObject(this.id).badges;
  }

  /**
   * Custom badge, if the user has one
   */
  get customBadge(): { image: File; label: string } | undefined {
    return this.#collection.getUnderlyingObject(this.id).customBadge;
  }

  /**
   * Name style, limited to the parts the user's perks allow
   */
  get nameStyle(): NameStyle | undefined {
    return this.#collection.getUnderlyingObject(this.id).nameStyle;
  }

  /**
   * Cipher membership, if the user has one
   */
  get cipher(): UserCipher | undefined {
    return this.#collection.getUnderlyingObject(this.id).cipher;
  }

  /**
   * Perk bitfield
   * (normally only known for the session user, 0 for everyone else; editing
   * another account caches its perks from the response, which then go stale)
   */
  get perks(): number {
    return this.#collection.getUnderlyingObject(this.id).perks ?? 0;
  }

  /**
   * Check whether the user has a perk
   * (only meaningful for the session user)
   * @param perk Perk
   * @returns Whether the perk is set
   */
  hasPerk(perk: UserPerks): boolean {
    return (this.perks & perk) === perk;
  }

  /**
   * Whether this user advertises E2EE opt-in.
   *
   * Discovery / UI hint ONLY (invariant 2): it may trigger an ATTEMPT to
   * establish encryption (sender-initiated upgrade), but actual capability
   * always derives from a fetched, signature-verified key bundle — and a
   * pinned conversation never downgrades because this flag flips.
   */
  get e2eeEnabled(): boolean {
    return this.#collection.getUnderlyingObject(this.id).e2eeEnabled ?? false;
  }

  /**
   * Whether this account only accepts encrypted direct messages and groups.
   *
   * Public, server-reported. The server refuses plain writes to or from
   * such an account; clients use this to block instead of falling back.
   */
  get e2eeOnly(): boolean {
    return this.#collection.getUnderlyingObject(this.id).e2eeOnly === true;
  }

  /**
   * Whether this account has message status (delivered / opened marks in
   * 1:1 direct messages) turned on in its privacy settings. On unless the
   * server sent an explicit false.
   *
   * Only meaningful for the session user: the server sends privacy
   * settings on the session user's own object alone, so it reads true for
   * everyone else. Whether marks show in a given DM is the combined answer
   * in `client.channelStatus`, not this.
   */
  get messageStatusSetting(): boolean {
    return (
      this.#collection.getUnderlyingObject(this.id).messageStatusSetting !==
      false
    );
  }

  /**
   * Pronouns, if the user set any
   */
  get pronouns(): string | undefined {
    return this.#collection.getUnderlyingObject(this.id).pronouns;
  }

  /**
   * User Status
   */
  get status():
    | {
        text?: string | null;
        presence?: Presence | null;
        activity?: { name: string; started_at?: string } | null;
      }
    | undefined {
    // TODO: issue with API, upstream fix required #319
    if (!this.online)
      return { text: undefined, presence: "Invisible" as const };
    return this.#collection.getUnderlyingObject(this.id).status;
  }

  /**
   * Game or application the user is currently playing, if online
   */
  get activity(): { name: string; started_at?: string } | undefined {
    return (this.online && this.status?.activity) || undefined;
  }

  /**
   * Linked streaming channels (Twitch / YouTube)
   */
  get connections(): UserConnection[] {
    return this.#collection.getUnderlyingObject(this.id).connections ?? [];
  }

  /**
   * Linked streaming channels that are currently live
   */
  get liveConnections(): UserConnection[] {
    return this.connections.filter((connection) => connection.live);
  }

  /**
   * Relationship with user
   */
  get relationship(): string {
    return this.#collection.getUnderlyingObject(this.id).relationship;
  }

  /**
   * Note the user attached to their pending friend request, if any
   * (only ever present on an incoming request)
   */
  get relationshipNote(): string | undefined {
    return this.#collection.getUnderlyingObject(this.id).relationshipNote;
  }

  /**
   * Who may fetch the user's profile page
   * (meaningful on the session user's own object only)
   */
  get profileVisibility(): "Everyone" | "Friends" {
    return (
      this.#collection.getUnderlyingObject(this.id).profileVisibility ??
      "Everyone"
    );
  }

  /**
   * Whether the user is online
   */
  get online(): boolean {
    return this.#collection.getUnderlyingObject(this.id).online;
  }

  /**
   * Whether the user is privileged
   */
  get privileged(): boolean {
    return this.#collection.getUnderlyingObject(this.id).privileged;
  }

  /**
   * Flags
   */
  get flags(): number {
    return this.#collection.getUnderlyingObject(this.id).flags;
  }

  /**
   * Bot information
   */
  get bot(): { owner: string } | undefined {
    return this.#collection.getUnderlyingObject(this.id).bot;
  }

  /**
   * Whether this is a temporary guest account, one that joined a single
   * server from an invite link without signing up.
   *
   * Set by the server and public. A guest whose details arrived malformed
   * is still a guest.
   */
  get guest(): boolean {
    return this.#collection.getUnderlyingObject(this.id).guestInfo != null;
  }

  /**
   * When the guest account is removed, unless it is turned into a full
   * account first
   */
  get guestExpiresAt(): Date | undefined {
    return this.#collection.getUnderlyingObject(this.id).guestInfo?.expiresAt;
  }

  /**
   * The only server this guest may be in
   */
  get guestServerId(): string | undefined {
    return this.#collection.getUnderlyingObject(this.id).guestInfo?.serverId;
  }

  /**
   * Whether this user is ourselves
   */
  get self(): boolean {
    return this.#collection.client.user === this;
  }

  /**
   * URL to the user's default avatar
   */
  get defaultAvatarURL(): string {
    return `${this.#collection.client.options.baseURL}/users/${
      this.id
    }/default_avatar?v=2`;
  }

  /**
   * URL to the user's avatar
   */
  get avatarURL(): string {
    return this.avatar?.createFileURL() ?? this.defaultAvatarURL;
  }

  /**
   * URL to the user's animated avatar
   */
  get animatedAvatarURL(): string {
    return this.avatar?.createFileURL(true) ?? this.defaultAvatarURL;
  }

  /**
   * Presence
   */
  get presence(): Presence {
    return this.online ? (this.status?.presence ?? "Online") : "Invisible";
  }

  /**
   * Generate status message
   * @param translate Translation function
   * @returns Status message
   */
  statusMessage(
    translate: (presence: Presence) => string = (a) => a,
  ): string | undefined {
    return this.online
      ? (this.status?.text ??
          (this.presence === "Focus" ? translate("Focus") : undefined))
      : undefined;
  }

  /**
   * Permissions against this user
   *
   * Worked out locally, so the guest rules of the backend's
   * calculate_user_permissions are repeated here. The server still makes
   * the real decision on every request.
   */
  get permission(): number {
    // toward yourself the guest rules do not apply, so a guest keeps the
    // same full permission over their own user that everyone else has
    const sessionUser = this.#collection.client.user;
    if (sessionUser?.id === this.id) return this.#permissionIgnoringGuests;

    // a guest has no permissions toward any other user, so no DMs, friend
    // requests or profiles
    if (sessionUser?.guest) return 0;

    // nobody else can message a guest; Access stays so that the guest's
    // name and avatar still load
    if (this.guest) {
      return this.#permissionIgnoringGuests & UserPermission.Access;
    }

    return this.#permissionIgnoringGuests;
  }

  /**
   * Permissions against this user from relationship and mutual servers or
   * groups alone, before the guest rules
   */
  get #permissionIgnoringGuests(): number {
    let permissions = 0;
    switch (this.relationship) {
      case "Friend":
      case "User":
        return U32_MAX;
      case "Blocked":
      case "BlockedOther":
        return UserPermission.Access;
      case "Incoming":
      case "Outgoing":
        permissions = UserPermission.Access;
    }

    if (
      this.#collection.client.channels.find(
        (channel) =>
          (channel.type === "Group" || channel.type === "DirectMessage") &&
          channel.recipientIds.has(this.id),
      ) ||
      this.#collection.client.serverMembers.find(
        (member) => member.id.user === this.id,
      )
    ) {
      // a mutual server or group is enough to message someone, mirroring
      // the backend's calculate_user_permissions
      permissions |=
        UserPermission.Access |
        UserPermission.ViewProfile |
        UserPermission.SendMessage;
    }

    return permissions;
  }

  /**
   * Edit the user
   * @param data Changes
   */
  async edit(data: DataEditUserExt): Promise<void> {
    this.#collection.updateUnderlyingObject(
      this.id,
      hydrate(
        "user",
        await this.#collection.client.api.patch(
          `/users/${
            this.id === this.#collection.client.user?.id ? "@me" : this.id
          }`,
          // The server accepts fields newer than the published route type
          data as DataEditUser,
        ),
        this.#collection.client,
        false,
      ),
    );
  }

  /**
   * Change the username of the current user
   * @param username New username
   * @param password Current password; leave out for an account with no
   * password, which gives a ticket instead
   * @param ticket Valid MFA ticket token
   */
  async changeUsername(
    username: string,
    password?: string,
    ticket?: string,
  ): Promise<APIUser> {
    return await this.#collection.client.api.patch(
      "/users/@me/username",
      // The server accepts password missing; the published type does not
      {
        username,
        ...(password === undefined ? {} : { password }),
      } as DataChangeUsername,
      ticket === undefined
        ? undefined
        : { headers: { "X-MFA-Ticket": ticket } },
    );
  }

  /**
   * Open a DM with a user
   * @returns DM Channel
   */
  async openDM(): Promise<Channel> {
    let dm = [...this.#collection.client.channels.values()].find(
      (x) => x.type === "DirectMessage" && x.recipient == this,
    );

    if (dm) {
      if (!dm.active) {
        this.#collection.client.channels.updateUnderlyingObject(
          dm.id,
          "active",
          true,
        );
      }
    } else {
      const data = await this.#collection.client.api.get(
        `/users/${this.id as ""}/dm`,
      );

      dm = this.#collection.client.channels.getOrCreate(data._id, data)!;
    }

    return dm;
  }

  /**
   * Send a friend request to a user
   */
  async addFriend(): Promise<User> {
    let discriminator = this.discriminator;
    if (!discriminator) {
      const fresh = await this.#collection.fetch(this.id);
      discriminator = fresh.discriminator;
    }

    const user = await this.#collection.client.api.post(`/users/friend`, {
      username: this.username + "#" + discriminator,
    });

    return this.#collection.getOrCreate(user._id, user);
  }

  /**
   * Remove a user from the friend list
   */
  async removeFriend(): Promise<void> {
    await this.#collection.client.api.delete(`/users/${this.id as ""}/friend`);
  }

  /**
   * Block a user
   */
  async blockUser(): Promise<void> {
    await this.#collection.client.api.put(`/users/${this.id as ""}/block`);
  }

  /**
   * Unblock a user
   */
  async unblockUser(): Promise<void> {
    await this.#collection.client.api.delete(`/users/${this.id as ""}/block`);
  }

  /**
   * Fetch the profile of a user
   * @returns The profile of the user
   */
  async fetchProfile(): Promise<UserProfile> {
    return new UserProfile(
      this.#collection.client,
      await this.#collection.client.api.get(`/users/${this.id as ""}/profile`),
    );
  }

  /**
   * Fetch the mutual connections of the current user and a target user
   * @returns The mutual connections of the current user and a target user
   */
  async fetchMutual(): Promise<{ users: string[]; servers: string[] }> {
    return await this.#collection.client.api.get(
      `/users/${this.id as ""}/mutual`,
    );
  }

  /**
   * The typed client's request tables predate the respect routes — an
   * unknown body-carrying route silently serializes `{}` (the
   * queryMembersExperimental precedent), so ALL respect calls go through
   * raw fetch.
   */
  #rawApi(): { baseURL: string; auth: Record<string, string> } {
    return this.#collection.client.api as unknown as {
      baseURL: string;
      auth: Record<string, string>;
    };
  }

  /**
   * Fetch this user's respect wall (newest-edited first), hydrating the
   * authors into the user cache so they render for strangers-to-the-viewer.
   */
  async fetchRespect(): Promise<{ respect: RespectEntry[]; users: User[] }> {
    const api = this.#rawApi();
    const response = await fetch(`${api.baseURL}/users/${this.id}/respect`, {
      headers: api.auth,
    });
    if (!response.ok)
      throw await response.json().catch(() => new Error(response.statusText));
    const data = (await response.json()) as {
      respect: RespectEntry[];
      users: APIUser[];
    };

    return batch(() => ({
      respect: data.respect,
      users: data.users.map((user) =>
        this.#collection.client.users.getOrCreate(user._id, user),
      ),
    }));
  }

  /**
   * Write (or rewrite) your respect on this user's wall. One entry per
   * author — giving respect again edits your existing entry in place.
   */
  async giveRespect(content: string): Promise<RespectEntry> {
    const api = this.#rawApi();
    const response = await fetch(`${api.baseURL}/users/${this.id}/respect`, {
      method: "PUT",
      headers: { ...api.auth, "Content-Type": "application/json" },
      body: JSON.stringify({ content }),
    });
    if (!response.ok)
      throw await response.json().catch(() => new Error(response.statusText));
    return (await response.json()) as RespectEntry;
  }

  /**
   * Delete a respect entry from this user's wall by its author. Allowed for
   * the entry's author and the wall's owner. Idempotent.
   */
  async removeRespect(authorId: string): Promise<void> {
    const api = this.#rawApi();
    const response = await fetch(
      `${api.baseURL}/users/${this.id}/respect/${authorId}`,
      { method: "DELETE", headers: api.auth },
    );
    if (!response.ok)
      throw await response.json().catch(() => new Error(response.statusText));
  }
}

/**
 * A respect wall entry. Newer than the published stoat-api types.
 */
export type RespectEntry = {
  _id: string;
  target_id: string;
  author_id: string;
  content: string;
  /** ms since epoch, bumped on edit */
  updated_at: number;
};
