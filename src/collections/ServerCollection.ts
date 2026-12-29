import { batch } from "solid-js";

import type { Server as APIServer, Channel, DataCreateServer } from "stoat-api";

import { Server } from "../classes/Server.js";
import type { HydratedServer } from "../hydration/server.js";

import { ClassCollection } from "./Collection.js";

/**
 * Collection of Servers
 */
export class ServerCollection extends ClassCollection<Server, HydratedServer> {
  /**
   * Fetch server by ID
   *
   * This will not fetch channels!
   * @param id Id
   * @returns Server
   */
  async fetch(id: string): Promise<Server> {
    const server = this.get(id);
    if (server && !this.isPartial(id)) return server;
    const data = await this.client.api.get(`/servers/${id as ""}`, {
      include_channels: true,
    });

    return batch(() => {
      const channels = (data.channels as unknown as Channel[]).filter(
        (channel) => typeof channel !== "string",
      );
      for (const channel of channels) {
        this.client.channels.getOrCreate(channel._id, channel);
      }

      // This answer has whole channels where a server object has their ids
      const server = this.getOrCreate(data._id, {
        ...data,
        channels: (data.channels as (string | Channel)[]).map((channel) =>
          typeof channel === "string" ? channel : channel._id,
        ),
      } as APIServer);
      this.#applyProtectedFlags(channels);
      return server;
    });
  }

  /**
   * Get or create
   * @param id Id
   * @param data Data
   * @param isNew Whether this object is new
   */
  getOrCreate(id: string, data: APIServer, isNew = false): Server {
    // One-way, and for a server that is cached already too
    this.client.applyServerProtectedMode(
      id,
      (data as { protected_mode?: unknown }).protected_mode,
      true,
    );
    // The list of a server that is cached already counts too, though the cached
    // object keeps its own
    if (Array.isArray(data.channels)) {
      this.client.noteServerChannels(id, data.channels);
    }
    if (this.has(id) && !this.isPartial(id)) {
      return this.get(id)!;
    } else {
      const instance = new Server(this, id);
      this.create(id, "server", instance, this.client, data);
      if (isNew) this.client.emit("serverCreate", instance);
      return instance;
    }
  }

  /**
   * Get or return partial
   * @param id Id
   */
  getOrPartial(id: string): Server | undefined {
    if (this.has(id)) {
      return this.get(id)!;
    } else if (this.client.options.partials) {
      const instance = new Server(this, id);
      this.create(id, "server", instance, this.client, {
        id,
        partial: true,
      });
      return instance;
    }
  }

  /**
   * Create a server
   * @param data Server options; `protected_mode` makes it a Protected server,
   *   which can't be changed afterwards
   * @returns The newly-created server
   */
  async createServer(
    data: DataCreateServer & { protected_mode?: boolean },
  ): Promise<Server> {
    const { server, channels } = await this.client.api.post(
      `/servers/create`,
      data,
    );

    return this.adopt(server, channels);
  }

  /**
   * Store a server this user just made or joined, with its channels, from
   * the full objects the response carried.
   * @internal
   * @param server Server object
   * @param channels Its channel objects
   * @returns The stored server
   */
  adopt(server: APIServer, channels: Channel[]): Server {
    return batch(() => {
      for (const channel of channels) {
        this.client.channels.getOrCreate(channel._id, channel);
      }

      const stored = this.getOrCreate(server._id, server, true);
      this.#applyProtectedFlags(channels);
      return stored;
    });
  }

  /**
   * Apply each full channel object's `protected` field one-way, as Ready and
   * ChannelCreate do (plan D1): `true` pins and notifies; a pinned channel
   * without it is reported as stripped.
   * @param channels Full channel objects from the response
   */
  #applyProtectedFlags(channels: { _id: string }[]): void {
    for (const channel of channels) {
      this.client.applyProtectedFlag(
        channel._id,
        (channel as { protected?: unknown }).protected,
        true,
      );
    }
  }
}
