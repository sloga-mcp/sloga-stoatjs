import { Channel, Client, Server, ServerMember } from "../index.js";

import {
  ALLOW_IN_TIMEOUT,
  DEFAULT_PERMISSION_DIRECT_MESSAGE,
  DEFAULT_PERMISSION_VIEW_ONLY,
  GUEST_MASK,
  Permission,
  UserPermission,
} from "./definitions.js";

/**
 * Check whether `b` is present in `a`
 * @param a Input A
 * @param b Inputs (OR'd together)
 */
export function bitwiseAndEq(a: bigint, ...b: bigint[]): boolean {
  const value = b.reduce((prev, cur) => prev | cur, 0n);
  return (value & a) === value;
}

/**
 * Permissions against a given object, before the guest step. Not exported:
 * everything outside this file goes through calculatePermission, which
 * applies the guest step to this result. The recursive calls in here stay
 * on this function so the guest step runs once, at the end.
 * @param target Target object to check permissions against
 * @param options Additional options to use when calculating
 */
function calculateBasePermission(
  client: Client,
  target: Channel | Server,
  options?: {
    /**
     * Pretend to be another ServerMember
     */
    member?: ServerMember;
  },
): bigint {
  const user = options?.member ? options?.member.user : client.user;
  // A staff account has no special powers in a Protected server, as on the
  // server; one that owns it keeps them through being the owner below
  const inProtectedServer =
    target instanceof Server ? target.protectedMode : target.inPinnedServer;
  if (user?.privileged && !inProtectedServer) {
    return Permission.GrantAllSafe;
  }

  if (target instanceof Server) {
    // 1. Check if owner.
    if (target.ownerId === user?.id) {
      return Permission.GrantAllSafe;
    } else {
      // 2. Get ServerMember.
      const member = options?.member ??
        client.serverMembers.getByKey({
          user: user!.id,
          server: target.id,
        }) ?? { roles: null, timeout: null };

      if (!member) return 0n;

      // 3. Apply allows from default_permissions.
      let perm = BigInt(target.defaultPermissions);

      // 4. If user has roles, iterate in order.
      if (member.roles && target.roles) {
        // 5. Apply allows and denies from roles.
        const permissions = member.orderedRoles.map(
          (role) => role.permissions ?? { a: 0, d: 0 },
        );

        for (const permission of permissions) {
          perm = (perm | BigInt(permission.a)) & ~BigInt(permission.d);
        }
      }

      // 5. Revoke permissions if ServerMember is timed out.
      if (member.timeout && member.timeout > new Date()) {
        perm = perm & BigInt(ALLOW_IN_TIMEOUT);
      }

      return perm;
    }
  } else {
    // 1. Check channel type.
    switch (target.type) {
      case "SavedMessages":
        return Permission.GrantAllSafe;
      case "DirectMessage": {
        // 2. Determine user permissions.
        const user_permissions = target.recipient?.permission || 0;

        // 3. Check if the user can send messages.
        if (user_permissions & UserPermission.SendMessage) {
          return DEFAULT_PERMISSION_DIRECT_MESSAGE;
        } else {
          return DEFAULT_PERMISSION_VIEW_ONLY;
        }
      }
      case "Group": {
        // 2. Check if user is owner.
        if (target.ownerId === user!.id) {
          return Permission.GrantAllSafe;
        } else {
          // 3. Pull out group permissions.
          return target.permissions ?? DEFAULT_PERMISSION_DIRECT_MESSAGE;
        }
      }
      case "Thread": {
        // Threads own no overrides of their own — permissions delegate
        // entirely to the parent channel (text channel, or forum for forum
        // posts; mirrors the server's parent-substituted permission query).
        // Deny-all when the parent is missing or not thread-capable, so a
        // role denied ViewChannel on the parent can never read the thread.
        const parent = target.parent;
        if (!parent || (parent.type !== "TextChannel" && parent.type !== "Forum"))
          return 0n;
        return calculateBasePermission(client, parent, options);
      }
      case "Forum":
      case "TextChannel": {
        // 2. Get server.
        const server = target.server;
        if (typeof server === "undefined") return 0n;

        // 3. If server owner, just grant all permissions.
        if (server.ownerId === user?.id) {
          return Permission.GrantAllSafe;
        } else {
          // 4. Get ServerMember.
          const member = options?.member ??
            client.serverMembers.getByKey({
              user: user!.id,
              server: server.id,
            }) ?? { roles: null, timeout: null };

          if (!member) return 0n;

          // 5. Calculate server base permissions.
          let perm = BigInt(calculateBasePermission(client, server, options));

          // 6. Apply default allows and denies for channel.
          if (target.defaultPermissions) {
            perm =
              (perm | BigInt(target.defaultPermissions.a)) &
              ~BigInt(target.defaultPermissions.d);
          }

          // 7. If user has roles, iterate in order.
          if (member.roles && target.rolePermissions && server.roles) {
            // 5. Apply allows and denies from roles.
            const roles = member.orderedRoles.map(({ id }) => id);

            for (const id of roles) {
              const override = target.rolePermissions[id];
              if (override) {
                perm = (perm | BigInt(override.a)) & ~BigInt(override.d);
              }
            }
          }

          // 8. Revoke permissions if ServerMember is timed out.
          if (member.timeout && member.timeout > new Date()) {
            perm = perm & BigInt(ALLOW_IN_TIMEOUT);
          }

          return perm;
        }
      }
    }

    return 0n;
  }
}

/**
 * Calculate permissions against a given object
 * @param target Target object to check permissions against
 * @param options Additional options to use when calculating
 */
export function calculatePermission(
  client: Client,
  target: Channel | Server,
  options?: {
    /**
     * Pretend to be another ServerMember
     */
    member?: ServerMember;
  },
): bigint {
  const perm = calculateBasePermission(client, target, options);

  // Guest step. It runs last, on the finished result, so it also covers the
  // privileged and owner returns above, and no role or channel override can
  // give a guest more than the mask. The server does the same in
  // crates/core/permissions/src/impl.rs: restrict(GUEST_MASK) is the final
  // step of both the server and the channel calculus, and the channel
  // calculus returns nothing for a channel that
  // is_channel_closed_to_guests (crates/core/database/src/util/permissions.rs)
  // reports closed. Keep the two in step.
  //
  // Who is a guest: only a user known to be one, for the session user and
  // for options.member alike. With options.member the member's user may
  // not be loaded, and then nothing here says whether the member is a
  // guest. Such a member is not masked here. This only affects what the
  // client shows for another member. The server decides what that member
  // can actually do.
  const user = options?.member ? options.member.user : client.user;
  if (user?.guest !== true) return perm;

  // Server target: masked and nothing more. The server's mature flag is
  // not read here, because the backend's server calculus does not read it
  // either. A guest of a mature server keeps the masked server value and
  // gets nothing in any of its channels.
  if (target instanceof Server) return BigInt(perm) & GUEST_MASK;

  // A guest only has permissions in a text or voice channel of the server
  // they joined (a voice channel is a TextChannel). Everything else gives
  // nothing: saved messages, DMs, groups, forum channels, and threads and
  // forum posts whatever their parent is, so a thread does not fall back
  // to its parent here.
  if (target.type !== "TextChannel") return 0n;

  // Mature and protected channels are closed to guests, and so is every
  // channel of a Protected server.
  if (target.mature || client.stripsPlainRows(target.id)) return 0n;

  // So is every channel of a mature server, and a channel whose server is
  // not loaded. The server sends `nsfw` only when it is true, and hydration
  // stores nothing for a key that was not sent, so Server.mature is
  // undefined, not false, for an ordinary server. Undefined therefore has
  // to count as not mature, or no guest would see any channel. Any other
  // value that is not false closes the channel.
  const server = target.server;
  if (!server) return 0n;
  const serverMature: boolean | undefined = server.mature;
  if (serverMature !== false && serverMature !== undefined) return 0n;

  // The timeout restriction is already applied by this point, so a
  // timed-out guest ends with ViewChannel and ReadMessageHistory only.
  return BigInt(perm) & GUEST_MASK;
}
