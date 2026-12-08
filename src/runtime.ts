import { smokeTestAgent } from "./acp/process.js";
import { SessionManager } from "./acp/session-manager.js";
import { SessionStateStore } from "./acp/state.js";
import { ArtifactBroker } from "./artifacts/broker.js";
import { BotController } from "./bot/controller.js";
import type { BotConfig } from "./config/schema.js";
import { ConfigStore } from "./config/store.js";
import { QQApi } from "./qq/api.js";
import { QQGateway } from "./qq/gateway.js";
import { bindProactiveTextSender } from "./qq/proactive.js";
import { QQSender } from "./qq/sender.js";

export class BotRuntime {
  private readonly sessions: SessionManager;
  private readonly gateway: QQGateway;
  private readonly controller: BotController;

  private constructor(
    config: BotConfig,
    store: ConfigStore,
    api: QQApi,
    private readonly artifacts: ArtifactBroker,
    private readonly log: (message: string) => void,
  ) {
    let controller!: BotController;
    const getConfig = () => controller.getConfig();
    this.sessions = new SessionManager(
      config,
      new SessionStateStore(store.paths.sessions),
      artifacts,
      log,
      (key) => bindProactiveTextSender(api, getConfig, key),
    );
    const sender = new QQSender(api, getConfig, log);
    controller = new BotController(config, store, this.sessions, sender, log);
    this.controller = controller;
    this.gateway = new QQGateway(
      api,
      store.paths.state,
      (message) => controller.handleMessage(message),
      log,
    );
  }

  static async create(
    config: BotConfig,
    store: ConfigStore,
    log: (message: string) => void,
  ): Promise<BotRuntime> {
    const api = await QQApi.fromConfig(config.qq);
    await api.getAccessToken();
    const artifacts = new ArtifactBroker(log);
    await artifacts.start();
    const testArtifacts = artifacts.createSession(config.agent.cwd);
    try {
      await smokeTestAgent(config.agent, [testArtifacts.mcpServer]);
      return new BotRuntime(config, store, api, artifacts, log);
    } catch (error) {
      await artifacts.stop();
      throw error;
    } finally {
      testArtifacts.dispose();
    }
  }

  async start(): Promise<void> {
    this.sessions.start();
    try {
      await this.gateway.start();
      await this.gateway.ready;
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    await Promise.allSettled([this.gateway.stop(), this.sessions.stop()]);
    await this.artifacts.stop();
  }
}
