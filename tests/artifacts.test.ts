import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ArtifactBroker, type ArtifactSession } from "../src/artifacts/broker.js";
import {
  MAX_ARTIFACT_BYTES,
  prepareArtifact,
  type PreparedArtifact,
} from "../src/artifacts/file.js";
import { createInitialConfig } from "../src/config/schema.js";
import { QQApi, type QQSendTextInput } from "../src/qq/api.js";
import { bindProactiveTextSender } from "../src/qq/proactive.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const MP4 = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from("ftypisom", "ascii"),
  Buffer.from([0x00, 0x00, 0x02, 0x00]),
  Buffer.from("isommp42", "ascii"),
]);

test("artifact files are contained, typed, and size-limited", async () => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), "qq-artifacts-files-"));
  const root = path.join(parent, "workspace");
  const outside = path.join(parent, "outside.png");
  await fs.mkdir(root);
  try {
    await fs.writeFile(path.join(root, "image.png"), PNG);
    await fs.writeFile(path.join(root, "image.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    await fs.writeFile(path.join(root, "video.mp4"), MP4);
    await fs.writeFile(path.join(root, "voice.silk"), Buffer.from("#!SILK_V3voice"));
    await fs.writeFile(path.join(root, "voice.mp3"), Buffer.from("ID3voice"));
    await fs.writeFile(
      path.join(root, "voice.wav"),
      Buffer.concat([
        Buffer.from("RIFF"),
        Buffer.alloc(4),
        Buffer.from("WAVEvoice"),
      ]),
    );
    await fs.writeFile(
      path.join(root, "voice.ogg"),
      Buffer.from("OggS\0\0\0\0OpusHeadvoice"),
    );
    await fs.writeFile(path.join(root, "notes.txt"), "not an image");
    await fs.writeFile(outside, PNG);
    await fs.symlink(outside, path.join(root, "escaped.png"));
    const oversized = await fs.open(path.join(root, "oversized.png"), "w");
    await oversized.truncate(MAX_ARTIFACT_BYTES + 1);
    await oversized.close();

    const png = await prepareArtifact(root, "image.png");
    assert.equal(png.kind, "image");
    assert.equal(png.mimeType, "image/png");
    assert.equal(png.fileName, "image.png");
    assert.deepEqual(png.data, PNG);

    const jpeg = await prepareArtifact(root, "image.jpg");
    assert.equal(jpeg.kind, "image");
    assert.equal(jpeg.mimeType, "image/jpeg");

    const video = await prepareArtifact(root, "video.mp4");
    assert.equal(video.kind, "video");
    assert.equal(video.mimeType, "video/mp4");

    const voiceTypes = await Promise.all(
      ["voice.silk", "voice.mp3", "voice.wav", "voice.ogg"].map(
        (fileName) => prepareArtifact(root, fileName),
      ),
    );
    assert.deepEqual(
      voiceTypes.map(({ kind, mimeType }) => ({ kind, mimeType })),
      [
        { kind: "voice", mimeType: "audio/silk" },
        { kind: "voice", mimeType: "audio/mpeg" },
        { kind: "voice", mimeType: "audio/wav" },
        { kind: "voice", mimeType: "audio/ogg" },
      ],
    );
    const text = await prepareArtifact(root, "notes.txt");
    assert.equal(text.kind, "file");
    assert.equal(text.mimeType, "application/octet-stream");
    assert.equal(text.data.toString(), "not an image");
    await assert.rejects(
      prepareArtifact(root, outside),
      /inside the agent working directory/,
    );
    await assert.rejects(
      prepareArtifact(root, "escaped.png"),
      /inside the agent working directory/,
    );
    await assert.rejects(prepareArtifact(root, "oversized.png"), /20 MiB upload limit/);
  } finally {
    await fs.rm(parent, { recursive: true, force: true });
  }
});

test("HTTP MCP exposes explicit, token-isolated artifact delivery", async () => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), "qq-artifacts-mcp-"));
  const firstRoot = path.join(parent, "first");
  const secondRoot = path.join(parent, "second");
  await fs.mkdir(firstRoot);
  await fs.mkdir(secondRoot);
  await fs.writeFile(path.join(firstRoot, "video.mp4"), MP4);
  await fs.writeFile(path.join(secondRoot, "notes.txt"), "ordinary file");

  const logs: string[] = [];
  const broker = new ArtifactBroker((message) => logs.push(message));
  await broker.start();
  const firstSession = broker.createSession(firstRoot);
  const secondSession = broker.createSession(secondRoot);
  const firstClient = await connect(firstSession);
  const secondClient = await connect(secondSession);
  const firstDeliveries: PreparedArtifact[] = [];
  const secondDeliveries: PreparedArtifact[] = [];
  try {
    const tools = await firstClient.client.listTools();
    assert.deepEqual(tools.tools.map(({ name }) => name), ["send_artifact"]);
    assert.deepEqual(tools.tools[0]?.inputSchema.required, ["path"]);

    const inactive = await firstClient.client.callTool({
      name: "send_artifact",
      arguments: { path: "video.mp4" },
    });
    assert.equal(inactive.isError, true);
    assert.match(textResult(inactive), /only during an active QQ turn/);

    firstSession.beginTurn(async (artifact, caption) => {
      firstDeliveries.push(artifact);
      assert.equal(artifact.kind, "video");
      assert.equal(caption, "First video");
      return { alreadySent: false };
    });
    secondSession.beginTurn(async (artifact) => {
      secondDeliveries.push(artifact);
      assert.equal(artifact.kind, "file");
      return { alreadySent: false };
    });

    const sent = await firstClient.client.callTool({
      name: "send_artifact",
      arguments: { path: "video.mp4", caption: "First video" },
    });
    assert.equal(sent.isError, undefined);
    assert.equal(textResult(sent), "Sent video.mp4 to QQ.");
    assert.equal(firstDeliveries.length, 1);
    assert.equal(secondDeliveries.length, 0);

    const escaped = await firstClient.client.callTool({
      name: "send_artifact",
      arguments: { path: "../second/notes.txt" },
    });
    assert.equal(escaped.isError, true);
    assert.match(textResult(escaped), /inside the agent working directory/);

    await secondClient.client.callTool({
      name: "send_artifact",
      arguments: { path: "notes.txt" },
    });
    assert.equal(firstDeliveries.length, 1);
    assert.equal(secondDeliveries.length, 1);
    assert.notEqual(firstDeliveries[0]?.digest, secondDeliveries[0]?.digest);

    const config = httpConfig(firstSession);
    const unauthorized = await fetch(config.url, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${"0".repeat(64)}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
    });
    assert.equal(unauthorized.status, 401);
    assert.deepEqual(logs, []);
  } finally {
    firstSession.endTurn();
    secondSession.endTurn();
    await Promise.all([
      firstClient.transport.close(),
      secondClient.transport.close(),
    ]);
    firstSession.dispose();
    secondSession.dispose();
    await broker.stop();
    await fs.rm(parent, { recursive: true, force: true });
  }
});

test("QQ MCP binds proactive text to its administrator's private chat and checks revocation", async (t) => {
  const config = createInitialConfig({
    appId: "app",
    clientSecretFile: "/unused/secret",
    agentCommand: "unused",
  });
  config.access.admins = ["owner"];
  const api = new QQApi("app", "secret");
  const sent: QQSendTextInput[] = [];
  t.mock.method(api, "sendText", async (input: QQSendTextInput) => {
    sent.push(input);
    return "proactive-message";
  });
  const broker = new ArtifactBroker(() => {});
  await broker.start();
  const transports: StreamableHTTPClientTransport[] = [];
  t.after(async () => {
    await Promise.all(transports.map((transport) => transport.close()));
    await broker.stop();
  });
  const connectConversation = async (key: string) => {
    const sender = bindProactiveTextSender(api, () => config, key);
    const { client, transport } = await connect(broker.createSession(process.cwd(), sender));
    transports.push(transport);
    return client;
  };
  const owner = await connectConversation("qqbot:app:direct:owner");
  assert.ok((await owner.listTools()).tools.some(({ name }) => name === "qq_send_message"));
  for (const key of ["qqbot:app:direct:other", "qqbot:app:group:owner", "qqbot:other:direct:owner"]) {
    const client = await connectConversation(key);
    assert.deepEqual((await client.listTools()).tools.map(({ name }) => name), ["send_artifact"]);
  }

  const redirected = await owner.callTool({
    name: "qq_send_message",
    arguments: { text: "Reminder", targetId: "other" },
  });
  assert.equal(redirected.isError, true);
  assert.equal(sent.length, 0);

  const call = () => owner.callTool({ name: "qq_send_message", arguments: { text: "Reminder" } });
  const delivered = await call();
  assert.equal(delivered.isError, undefined);
  assert.equal(sent[0]?.targetId, "owner");
  assert.equal(sent[0]?.replyToId, undefined);

  config.access.admins = [];
  const revoked = await call();
  assert.equal(revoked.isError, true);
  assert.match(textResult(revoked), /configured administrator/);
  assert.equal(sent.length, 1);
});

async function connect(session: ArtifactSession) {
  const config = httpConfig(session);
  const headers = Object.fromEntries(
    config.headers.map(({ name, value }) => [name, value]),
  );
  const transport = new StreamableHTTPClientTransport(new URL(config.url), {
    requestInit: { headers },
  });
  const client = new Client({
    name: "qq-bot-acp-test",
    version: "0.1.0",
  });
  await client.connect(transport);
  return { client, transport };
}

function httpConfig(session: ArtifactSession) {
  const config = session.mcpServer;
  assert.equal(config.type, "http");
  if (config.type !== "http") throw new Error("Expected HTTP MCP configuration");
  return config;
}

function textResult(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = "content" in result ? result.content[0] : undefined;
  assert.equal(content?.type, "text");
  return content?.type === "text" ? content.text : "";
}
