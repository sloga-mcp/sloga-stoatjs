import type { Invite, InviteResponse } from "stoat-api";

import type { Client } from "../Client.js";
import type { ServerFlags } from "../hydration/server.js";

import { File } from "./File.js";
import type { Server } from "./Server.js";

/**
 * Public Channel Invite
 */
export abstract class PublicChannelInvite {
  protected client?: Client;
  readonly type: Invite["type"] | "None";

  /**
   * Construct Channel Invite
   * @param client Client
   * @param type Type
   */
  constructor(client?: Client, type: Invite["type"] | "None" = "None") {
    this.client = client;
    this.type = type;
  }

  /**
   * Create an Invite from an API Invite Response
   * @param client Client
   * @param invite Data
   * @returns Invite
   */
  static from(client: Client, invite: InviteResponse): PublicChannelInvite {
    switch (invite.type) {
      case "Server":
        return new ServerPublicInvite(client, invite);
      default:
        return new UnknownPublicInvite(client);
    }
  }
}

/**
 * Public invite of unknown type
 */
export class UnknownPublicInvite extends PublicChannelInvite {}

/**
 * Public Server Invite
 */
export class ServerPublicInvite extends PublicChannelInvite {
  readonly code: string;
  readonly userName: string;
  readonly userAvatar?: File;

  readonly serverId: string;
  readonly serverName: string;
  readonly serverIcon?: File;
  readonly serverBanner?: File;
  readonly serverFlags: ServerFlags;
  readonly memberCount: number;

  readonly channelId: string;
  readonly channelName: string;
  readonly channelDescription?: string;

  /**
   * Whether the owner of a Protected server has a Sloga staff account;
   * `undefined` when the server can't tell, or didn't say.
   */
  readonly serverOwnerStaff: boolean | undefined;
  readonly #serverProtected: boolean;

  /**
   * Construct Server Invite
   * @param client Client
   * @param invite Invite
   */
  constructor(client: Client, invite: InviteResponse & { type: "Server" }) {
    super(client, "Server");

    this.code = invite.code;
    this.userName = invite.user_name;
    this.userAvatar = invite.user_avatar
      ? new File(client, invite.user_avatar)
      : undefined;

    this.serverId = invite.server_id;
    this.serverName = invite.server_name;
    this.serverIcon = invite.server_icon
      ? new File(client, invite.server_icon)
      : undefined;
    this.serverBanner = invite.server_banner
      ? new File(client, invite.server_banner)
      : undefined;
    this.serverFlags = invite.server_flags ?? 0;
    this.memberCount = invite.member_count;

    this.channelId = invite.channel_id;
    this.channelName = invite.channel_name;
    this.channelDescription = invite.channel_description!;

    // Newer than the generated type
    const { server_protected, server_owner_staff } = invite as {
      server_protected?: unknown;
      server_owner_staff?: unknown;
    };
    this.#serverProtected = server_protected === true;
    this.serverOwnerStaff =
      typeof server_owner_staff === "boolean" ? server_owner_staff : undefined;
  }

  /**
   * Whether the invite leads to a Protected server: it says so, or this
   * device already holds the server as one.
   */
  get serverProtected(): boolean {
    return (
      this.#serverProtected || this.client!.protectedServers.has(this.serverId)
    );
  }

  /**
   * Server (if it exists in cache)
   */
  get server(): Server | undefined {
    return this.client!.servers.get(this.serverId);
  }

  /**
   * Join the server
   */
  async join(): Promise<Server> {
    const existingServer = this.client!.servers.get(this.serverId);
    if (existingServer) return existingServer;

    const invite = await this.client!.api.post(`/invites/${this.code as ""}`);

    if (invite.type === "Server") {
      return this.client!.servers.adopt(invite.server, invite.channels);
    } else {
      throw "unreachable";
    }
  }
}
