import { z } from "zod";
import type { BotConfig } from "../config/schema.js";
import type { QQApi } from "./api.js";
import { directConversationPrefix } from "./types.js";

const MAX_PROACTIVE_TEXT_LENGTH = 1800;

export const proactiveTextSchema = z.string().trim().min(1).max(MAX_PROACTIVE_TEXT_LENGTH);

export type ProactiveTextSender = (text: string) => Promise<void>;

export async function sendProactiveText(
  api: QQApi,
  config: BotConfig,
  targetId: string,
  text: string,
): Promise<void> {
  if (api.appId !== config.qq.appId) {
    throw new Error("The QQ bot app ID changed. Restart the bridge before sending.");
  }
  if (!config.access.admins.includes(targetId)) {
    throw new Error("Proactive QQ messages can only be sent to a configured administrator's OpenID.");
  }
  const parsed = proactiveTextSchema.safeParse(text);
  if (!parsed.success) {
    throw new Error(`Proactive QQ messages must contain 1-${MAX_PROACTIVE_TEXT_LENGTH} characters.`);
  }
  const messageId = await api.sendText({
    chatType: "direct",
    targetId,
    text: parsed.data,
    signal: AbortSignal.timeout(20_000),
  });
  if (typeof messageId !== "string" || !messageId.trim()) {
    throw new Error("QQ did not acknowledge the proactive message with a message ID.");
  }
}

export function bindProactiveTextSender(
  api: QQApi,
  getConfig: () => BotConfig,
  conversationId: string,
): ProactiveTextSender | undefined {
  const prefix = directConversationPrefix(api.appId);
  if (!conversationId.startsWith(prefix)) return undefined;
  const targetId = conversationId.slice(prefix.length);
  if (!getConfig().access.admins.includes(targetId)) return undefined;
  return (text) => sendProactiveText(api, getConfig(), targetId, text);
}
