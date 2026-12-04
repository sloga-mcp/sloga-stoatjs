import type {
  File as APIFile,
  User as APIUser,
  BotInformation,
  RelationshipStatus,
  UserStatus,
} from "stoat-api";

import type { Client } from "../Client.js";
import { File } from "../classes/File.js";
import type { NameStyle, UserCipher } from "../types/perks.js";

import type { Hydrate } from "./index.js";

/**
 * A linked streaming channel (Twitch / YouTube / Kick), public by design.
 * Newer than the published stoat-api types.
 */
export type UserConnection = {
  platform: "Twitch" | "YouTube" | "Kick";
  handle: string;
  display_name: string;
  /** Serialized only when true */
  live?: boolean;
  live_title?: string;
  live_since?: string;
};

/**
 * Details of a temporary guest account. Set by the server and public.
 * A user without this is not a guest.
 */
export type GuestInfo = {
  /** When the guest account expires. Missing if the server sent no usable date. */
  expiresAt?: Date;
  /** The one server the guest was invited to. Missing if the server sent none. */
  serverId?: string;
};

/**
 * Read the `guest` field of a user object.
 *
 * Only an absent field, null or false means the user is not a guest and
 * gives undefined. Any other value means the user is a guest and gives an
 * object. Details are filled in only when they are valid: a bad date or an
 * empty server ID is left out, and a value that is not an object (true, a
 * string, a number) gives an empty object. A guest must never be mistaken
 * for a full account because of a malformed field.
 * @param raw Value of the `guest` field as received
 * @returns Guest details, or undefined for a user who is not a guest
 */
export function parseGuestInfo(raw: unknown): GuestInfo | undefined {
  if (raw === undefined || raw === null || raw === false) return undefined;

  const info: GuestInfo = {};
  if (typeof raw !== "object") return info;

  const { expires_at, server } = raw as {
    expires_at?: unknown;
    server?: unknown;
  };

  if (typeof expires_at === "string") {
    const expiresAt = new Date(expires_at);
    if (!Number.isNaN(expiresAt.getTime())) info.expiresAt = expiresAt;
  }

  if (typeof server === "string" && server.length > 0) info.serverId = server;

  return info;
}

/**
 * `e2ee_enabled` is newer than the published stoat-api types. It is a UI /
 * discovery hint ONLY (invariant 2) — actual E2EE capability always derives
 * from a fetched, signature-verified key bundle, never from this flag.
 * `connections` (linked streaming channels) is likewise newer than the
 * published types; absent = none.
 * `relationship_note` (note attached to an incoming friend request; only
 * ever present for the receiving session user) and `profile_visibility`
 * (self-only profile privacy setting) are newer than the published types.
 * `name_style` (already filtered by the server to what the user's perks
 * allow), `perks` (bitfield, skipped when 0; normally only sent for the
 * session user, though editing another account as staff or as its bot owner
 * returns that account's value), `custom_badge` and `cipher` (public Cipher
 * membership, absent = none) are likewise newer than the published types.
 * `e2ee_only` (the account only accepts encrypted direct messages and
 * groups) is public and newer than the published types. Full objects omit
 * it when false; an update that changes it carries an explicit boolean.
 * `privacy` (the session user's privacy settings) is newer than the
 * published types and only ever present on the session user's own object;
 * absent means every setting at its default.
 * `guest` (present only on a temporary guest account: when it expires and
 * the one server it belongs to) is set by the server, public and newer than
 * the published types. Absent = not a guest.
 */
type APIUserExt = APIUser & {
  e2ee_enabled?: boolean;
  e2ee_only?: boolean;
  connections?: UserConnection[];
  relationship_note?: string;
  profile_visibility?: ProfileVisibility;
  /** Pronouns are also newer than the published types; absent = unset. */
  pronouns?: string;
  name_style?: NameStyle;
  perks?: number;
  custom_badge?: { image: APIFile; label: string };
  cipher?: UserCipher;
  privacy?: UserPrivacy | null;
  guest?: { expires_at?: string; server?: string } | null;
};

/**
 * The session user's privacy settings, as the server sends them
 */
export type UserPrivacy = {
  /**
   * Whether message status (delivered / opened marks in 1:1 direct
   * messages) is on. Mutual: marks show only while both people have it on.
   */
  message_status?: boolean;
};

/** Who may fetch the user's profile page */
export type ProfileVisibility = "Everyone" | "Friends";

export type HydratedUser = {
  id: string;
  username: string;
  discriminator: string;
  displayName?: string;
  pronouns?: string;
  relationship: RelationshipStatus;
  relationshipNote?: string;
  relations: null;

  online: boolean;
  privileged: boolean;
  e2eeEnabled: boolean;
  e2eeOnly: boolean;
  profileVisibility: ProfileVisibility;
  messageStatusSetting: boolean;

  badges: UserBadges;
  flags: UserFlags;

  avatar?: File;
  status?: UserStatus & {
    activity?: { name: string; started_at?: string } | null;
  };
  bot?: BotInformation;
  connections: UserConnection[];

  nameStyle?: NameStyle;
  perks: number;
  customBadge?: { image: File; label: string };
  cipher?: UserCipher;
  /** Set only for a temporary guest account. Absent = not a guest. */
  guestInfo?: GuestInfo;
};

export const userHydration: Hydrate<APIUserExt, HydratedUser> = {
  keyMapping: {
    _id: "id",
    display_name: "displayName",
    e2ee_enabled: "e2eeEnabled",
    e2ee_only: "e2eeOnly",
    relationship_note: "relationshipNote",
    profile_visibility: "profileVisibility",
    name_style: "nameStyle",
    custom_badge: "customBadge",
    privacy: "messageStatusSetting",
    guest: "guestInfo",
  },
  functions: {
    id: (user) => user._id,
    username: (user) => user.username,
    discriminator: (user) => user.discriminator,
    displayName: (user) => user.display_name!,
    pronouns: (user) => user.pronouns,
    relationship: (user) => user.relationship!,
    // No default: an explicit undefined must CLEAR a stale note when the
    // relationship leaves the pending state (see the UserRelationship
    // handler, which forwards the key unconditionally)
    relationshipNote: (user) => user.relationship_note,
    relations: () => null,

    online: (user) => user.online!,
    privileged: (user) => user.privileged,
    // Serialized only when true (server skips false), so absence = false
    e2eeEnabled: (user) => user.e2ee_enabled ?? false,
    // Only runs when the key is present: an update carrying an explicit
    // false clears it, an update without the key keeps the known value
    e2eeOnly: (user) => user.e2ee_only === true,
    // Only ever serialized on the session user's own object
    profileVisibility: (user) => user.profile_visibility ?? "Everyone",
    // Only ever serialized on the session user's own object; missing (no
    // stored settings) means on, so only an explicit false turns it off
    messageStatusSetting: (user) => user.privacy?.message_status !== false,

    badges: (user) => user.badges!,
    flags: (user) => user.flags!,

    avatar: (user, ctx) => new File(ctx as Client, user.avatar!),
    status: (user) => user.status!,
    bot: (user) => user.bot!,
    // Serialized only when non-empty, so absence = none
    connections: (user) => user.connections ?? [],

    nameStyle: (user) => user.name_style,
    // Only runs when the key is present, so a partial update without it
    // keeps the known value. Normally only sent for the session user (an
    // edit of another account also returns that account's value), and the
    // session user's own updates carry an explicit 0 when the last perk is
    // lost
    perks: (user) => user.perks ?? 0,
    customBadge: (user, ctx) =>
      user.custom_badge && {
        image: new File(ctx as Client, user.custom_badge.image),
        label: user.custom_badge.label,
      },
    // Only runs when the key is present, so a partial update without it
    // keeps the known value; a lost membership arrives as clear "Cipher"
    cipher: (user) => user.cipher,
    // Only runs when the key is present, so a partial update without it
    // keeps the known value. Anything but null or false counts as a
    // guest, see parseGuestInfo
    guestInfo: (user) => parseGuestInfo(user.guest),
  },
  initialHydration: () => ({
    relationship: "None",
    e2eeEnabled: false,
    e2eeOnly: false,
    profileVisibility: "Everyone",
    messageStatusSetting: true,
    connections: [],
    // Skipped by the server when 0 and normally only sent for the session
    // user
    perks: 0,
    // No guestInfo entry: like the other optional fields, a user object
    // without `guest` hydrates without the key, which means not a guest
  }),
};

/**
 * Badges available to users
 */
export enum UserBadges {
  Developer = 1,
  Translator = 2,
  Supporter = 4,
  ResponsibleDisclosure = 8,
  Founder = 16,
  PlatformModeration = 32,
  ActiveSupporter = 64,
  Paw = 128,
  EarlyAdopter = 256,
  ReservedRelevantJokeBadge1 = 512,
  ReservedRelevantJokeBadge2 = 1024,
  /** Streamer in Sloga's Founding Streamer program */
  FoundingStreamer = 2048,
  /** Joined through a friend's referral */
  Welcomed = 4096,
  /** Referred friends to Sloga */
  Recruiter = 8192,
  /** Referred many friends to Sloga */
  RecruiterElite = 16384,
  /** Made a major donation to support Sloga */
  Patron = 32768,
}

/**
 * Flags attributed to users
 */
export enum UserFlags {
  Suspended = 1,
  Deleted = 2,
  Banned = 4,
}
