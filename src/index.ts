export * as API from "stoat-api";
export { Client, SessionAlreadyPresentError } from "./Client.js";
export type {
  ClientConfiguration,
  ClientOptions,
  ConfigLimits,
  ConfigUserLimits,
  Events,
  Session as PrivateSession,
  VoiceMoveRequest,
} from "./Client.js";
export * from "./classes/index.js";
export * from "./collections/index.js";
export { ConnectionState, EventClient } from "./events/EventClient.js";
export { BotFlags } from "./hydration/bot.js";
export { parseVoiceE2eeMode } from "./hydration/channel.js";
export type {
  HydratedChannel,
  HydratedChannelVoice,
  VoiceE2eeMode,
  VoiceEditData,
} from "./hydration/channel.js";
export { MessageFlags } from "./hydration/message.js";
export { ServerFlags } from "./hydration/server.js";
export { UserBadges, UserFlags } from "./hydration/user.js";
export type { HydratedUser, UserPrivacy } from "./hydration/user.js";
export * from "./lib/encryptedOnly.js";
export type {
  DataMessageSendWithEphemeral,
  MessageEphemeralSend,
} from "./lib/ephemeral.js";
export type { DirectMessageStatus } from "./lib/messageStatus.js";
export * from "./lib/mfaMethods.js";
export * from "./lib/protectedHistory.js";
export * from "./lib/protectedServer.js";
export * from "./lib/regex.js";
export type * from "./lib/watch.js";
export * from "./permissions/definitions.js";
export type * from "./types/passkeys.js";
export * from "./types/perks.js";
export * from "./types/prot.js";
