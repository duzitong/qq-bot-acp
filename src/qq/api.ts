import fs from "node:fs/promises";
import type { BotConfig } from "../config/schema.js";

const TOKEN_URL = "https://bots.qq.com/app/getAppAccessToken";
const API_BASE_URL = "https://api.sgroup.qq.com";

interface TokenResponse {
  access_token?: string;
  expires_in?: number | string;
  code?: number;
  err_code?: number;
}

interface GatewayResponse {
  url?: string;
}

export interface QQSendTextInput {
  chatType: "direct" | "group" | "channel";
  targetId: string;
  text: string;
  replyToId?: string;
  sequence?: number;
  markdown?: boolean;
  signal?: AbortSignal;
}

export type QQMediaFileType = 1 | 2 | 3 | 4;

export interface QQUploadMediaInput {
  chatType: "direct" | "group";
  targetId: string;
  data: Buffer;
  fileType: QQMediaFileType;
  fileName?: string;
}

export interface QQSendMediaInput {
  chatType: "direct" | "group";
  targetId: string;
  fileInfo: string;
  replyToId: string;
  sequence: number;
  caption?: string;
}

export interface QQSendStreamInput {
  targetId: string;
  text: string;
  replyToId: string;
  sequence: number;
  index: number;
  state: 1 | 10;
  contentType: "text" | "markdown";
  streamMessageId?: string;
}

export interface QQStreamMessageResponse {
  id: string;
  pendingCharacters?: number;
}

export class QQApi {
  private accessToken?: string;
  private tokenExpiresAt = 0;

  constructor(
    readonly appId: string,
    private readonly clientSecret: string,
  ) {}

  static async fromConfig(config: BotConfig["qq"]): Promise<QQApi> {
    const secret = (await fs.readFile(config.clientSecretFile, "utf8")).trim();
    if (!secret) throw new Error(`QQ client secret file is empty: ${config.clientSecretFile}`);
    return new QQApi(config.appId, secret);
  }

  async getAccessToken(force = false, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    if (!force && this.accessToken && Date.now() < this.tokenExpiresAt - 60_000) {
      return this.accessToken;
    }
    const response = await fetch(TOKEN_URL, {
      method: "POST",
      signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        appId: this.appId,
        clientSecret: this.clientSecret,
      }),
    });
    const body = (await response.json()) as TokenResponse;
    if (!response.ok || !body.access_token) {
      const code = body.code ?? body.err_code;
      throw new Error(
        `QQ authentication failed (${response.status}${typeof code === "number" ? `; code ${code}` : ""})`,
      );
    }
    const expiresIn = Number(body.expires_in ?? 7200);
    this.accessToken = body.access_token;
    this.tokenExpiresAt = Date.now() + Math.max(60, expiresIn) * 1000;
    return this.accessToken;
  }

  async getGatewayUrl(): Promise<string> {
    const response = await this.request("/gateway", { method: "GET" });
    const body = (await response.json()) as GatewayResponse;
    if (!body.url) throw new Error("QQ gateway response did not include a WebSocket URL");
    return body.url;
  }

  async sendText(input: QQSendTextInput): Promise<string | undefined> {
    const body = buildTextMessageBody(input);
    const endpoint =
      input.chatType === "direct"
        ? `/v2/users/${encodeURIComponent(input.targetId)}/messages`
        : input.chatType === "group"
          ? `/v2/groups/${encodeURIComponent(input.targetId)}/messages`
          : `/channels/${encodeURIComponent(input.targetId)}/messages`;
    const response = await this.request(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: input.signal,
    });
    const result = (await response.json().catch(() => ({}))) as { id?: string; message?: string };
    input.signal?.throwIfAborted();
    if (!response.ok) {
      throw new Error(`QQ send failed (${response.status}): ${JSON.stringify(result)}`);
    }
    return result.id;
  }

  async uploadMedia(input: QQUploadMediaInput): Promise<string> {
    const endpoint =
      input.chatType === "direct"
        ? `/v2/users/${encodeURIComponent(input.targetId)}/files`
        : `/v2/groups/${encodeURIComponent(input.targetId)}/files`;
    const response = await this.request(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        buildMediaUploadBody(input.data, input.fileType, input.fileName),
      ),
    });
    const result = (await response.json().catch(() => ({}))) as {
      file_info?: string;
      message?: string;
    };
    if (!response.ok || !result.file_info) {
      throw new Error(`QQ media upload failed (${response.status}): ${JSON.stringify(result)}`);
    }
    return result.file_info;
  }

  async sendMedia(input: QQSendMediaInput): Promise<string | undefined> {
    const endpoint =
      input.chatType === "direct"
        ? `/v2/users/${encodeURIComponent(input.targetId)}/messages`
        : `/v2/groups/${encodeURIComponent(input.targetId)}/messages`;
    const response = await this.request(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildMediaMessageBody(input)),
    });
    const result = (await response.json().catch(() => ({}))) as {
      id?: string;
      message?: string;
    };
    if (!response.ok) {
      throw new Error(`QQ media send failed (${response.status}): ${JSON.stringify(result)}`);
    }
    return result.id;
  }

  async sendStream(input: QQSendStreamInput): Promise<QQStreamMessageResponse> {
    const endpoint = `/v2/users/${encodeURIComponent(input.targetId)}/stream_messages`;
    const response = await this.request(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildStreamMessageBody(input)),
    });
    const result = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      const code = result.code ?? result.err_code;
      throw new Error(
        `QQ stream send failed (${response.status}${
          typeof code === "number" || typeof code === "string"
            ? `; code ${code}`
            : ""
        })`,
      );
    }
    return parseStreamMessageResponse(result);
  }

  private async request(endpoint: string, init: RequestInit, retry = true): Promise<Response> {
    const signal = init.signal ?? undefined;
    const token = await this.getAccessToken(false, signal);
    const response = await fetch(`${API_BASE_URL}${endpoint}`, {
      ...init,
      headers: {
        ...init.headers,
        authorization: `QQBot ${token}`,
        "x-union-appid": this.appId,
      },
    });
    if (response.status === 401 && retry) {
      await this.getAccessToken(true, signal);
      return this.request(endpoint, init, false);
    }
    return response;
  }
}

export function buildTextMessageBody(input: QQSendTextInput): Record<string, unknown> {
  if (input.chatType === "channel") {
    return { content: input.text, msg_id: input.replyToId };
  }
  const reply = input.replyToId === undefined
    ? {}
    : { msg_id: input.replyToId, msg_seq: input.sequence ?? 1 };
  if (input.markdown) {
    return {
      msg_type: 2,
      markdown: { content: input.text },
      ...reply,
    };
  }

  return {
    content: input.text,
    msg_type: 0,
    ...reply,
  };
}

export function buildMediaUploadBody(
  data: Buffer,
  fileType: QQMediaFileType,
  fileName?: string,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    file_type: fileType,
    file_data: data.toString("base64"),
    srv_send_msg: false,
  };
  if (fileType === 4) {
    if (!fileName?.trim()) {
      throw new Error("QQ ordinary file uploads require a file name");
    }
    body.file_name = sanitizeQQFileName(fileName);
  }
  return body;
}

export function buildMediaMessageBody(input: QQSendMediaInput): Record<string, unknown> {
  return {
    content: input.caption?.trim() || " ",
    msg_type: 7,
    media: { file_info: input.fileInfo },
    msg_id: input.replyToId,
    msg_seq: input.sequence,
  };
}

export function buildStreamMessageBody(
  input: QQSendStreamInput,
): Record<string, unknown> {
  return {
    input_mode: "replace",
    input_state: input.state,
    index: input.index,
    content_type: input.contentType,
    content_raw: input.text,
    msg_id: input.replyToId,
    ...(input.streamMessageId
      ? { stream_msg_id: input.streamMessageId }
      : {}),
    msg_seq: input.sequence,
  };
}

export function parseStreamMessageResponse(
  result: Record<string, unknown>,
): QQStreamMessageResponse {
  if (typeof result.id !== "string" || !result.id) {
    throw new Error("QQ stream response did not include a message ID");
  }
  if (
    result.remain_msg_len !== undefined &&
    (!Number.isInteger(result.remain_msg_len) ||
      (result.remain_msg_len as number) < 0)
  ) {
    throw new Error("QQ stream response included an invalid remaining length");
  }
  return {
    id: result.id,
    pendingCharacters:
      result.remain_msg_len === undefined
        ? undefined
        : result.remain_msg_len as number,
  };
}

function sanitizeQQFileName(fileName: string): string {
  const sanitized = fileName
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  return sanitized || "file";
}
