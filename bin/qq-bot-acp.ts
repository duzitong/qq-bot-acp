#!/usr/bin/env node

import fs from "node:fs/promises";
import { BotRuntime } from "../src/runtime.js";
import { resolveBotPaths } from "../src/config/paths.js";
import { ConfigStore } from "../src/config/store.js";
import { createInitialConfig } from "../src/config/schema.js";
import { QQApi } from "../src/qq/api.js";
import { sendProactiveText } from "../src/qq/proactive.js";

interface CliOptions {
  command: "start" | "init" | "help" | "send";
  instance?: string;
  appId?: string;
  clientSecretFile?: string;
  agent?: string;
  agentArgs: string[];
  cwd?: string;
  admins: string[];
  targetId?: string;
  text?: string;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.command === "help") {
    printHelp();
    return;
  }
  const paths = resolveBotPaths(options.instance);
  const store = new ConfigStore(paths);

  if (options.command === "init") {
    if (!options.appId || !options.clientSecretFile || !options.agent) {
      throw new Error(
        "init requires --app-id, --client-secret-file, and --agent",
      );
    }
    await fs.access(options.clientSecretFile);
    const config = createInitialConfig({
      appId: options.appId,
      clientSecretFile: options.clientSecretFile,
      agentCommand: options.agent,
      agentArgs: options.agentArgs,
      agentCwd: options.cwd,
    });
    await store.initialize(config);
    console.log(`Created ${paths.config}`);
    return;
  }

  if (options.command === "send") {
    if (!options.targetId || options.text === undefined) {
      throw new Error("send requires --to ADMIN_OPENID and --text TEXT");
    }
    const config = await store.read();
    const api = await QQApi.fromConfig(config.qq);
    await sendProactiveText(api, config, options.targetId, options.text);
    console.log("Sent a QQ direct message.");
    return;
  }

  if (options.admins.length > 0) {
    await store.bootstrapAdmins(options.admins);
  }

  let runtime: BotRuntime | undefined;
  const startup = await store.loadForStartup(async (config) => {
    const candidate = await BotRuntime.create(config, store, log);
    try {
      await candidate.start();
      runtime = candidate;
    } catch (error) {
      await candidate.stop();
      throw error;
    }
  });
  await store.markProven(startup.config);
  if (startup.source === "proven") {
    log(`Current config failed; restored proven config: ${startup.currentError?.message}`);
  }
  log(`Bot ready using ${startup.source} configuration`);

  const shutdown = async () => {
    log("Stopping...");
    await runtime?.stop();
    process.exitCode = 0;
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = {
    command: "start",
    agentArgs: [],
    admins: [],
  };
  let index = 0;
  if (args[0] === "init" || args[0] === "send") {
    options.command = args[0];
    index++;
  } else if (args[0] === "start") {
    index++;
  } else if (args[0] === "help" || args[0] === "--help" || args[0] === "-h") {
    options.command = "help";
    return options;
  }

  while (index < args.length) {
    const flag = args[index++];
    const value = args[index++];
    if (!value) throw new Error(`Missing value for ${flag}`);
    if (flag === "--instance") {
      options.instance = value;
      continue;
    }
    if (options.command === "send") {
      if (flag === "--to") options.targetId = value;
      else if (flag === "--text") options.text = value;
      else throw new Error(`Unknown send option: ${flag}`);
      continue;
    }
    switch (flag) {
      case "--app-id":
        options.appId = value;
        break;
      case "--client-secret-file":
        options.clientSecretFile = value;
        break;
      case "--agent":
        options.agent = value;
        break;
      case "--agent-arg":
        options.agentArgs.push(value);
        break;
      case "--cwd":
        options.cwd = value;
        break;
      case "--admin-openid":
        options.admins.push(value);
        break;
      default:
        throw new Error(`Unknown option: ${flag}`);
    }
  }
  return options;
}

function printHelp(): void {
  console.log(`qq-bot-acp

Initialize:
  qq-bot-acp init --app-id ID --client-secret-file PATH --agent COMMAND
                  [--agent-arg ARG] [--cwd PATH] [--instance NAME]

Start:
  qq-bot-acp [start] [--instance NAME] [--admin-openid OPENID]

Send a proactive private message without starting the bot or agent:
  qq-bot-acp send --to ADMIN_OPENID --text TEXT [--instance NAME]

--admin-openid is accepted only while the persisted administrator list is empty.
After startup, use /id privately to discover your bot-scoped OpenID.`);
}

function log(message: string): void {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
