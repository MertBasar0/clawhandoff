import type { BridgeTargetConfig, TargetTransport } from "../types.js";
import { A2ATransportAdapter } from "./a2a.js";
import { AcpTransportAdapter } from "./acp.js";
import { BrowserTransportAdapter } from "./browser.js";
import { ClaudeDesktopTransportAdapter } from "./claude-design.js";
import { CodexTransportAdapter } from "./codex.js";
import { GatewayTransportAdapter } from "./gateway.js";
import type { TransportAdapter } from "./types.js";

export type { DirectiveOverride, TransportAdapter, TransportHostContext } from "./types.js";
export {
  A2ATransportAdapter,
  AcpTransportAdapter,
  BrowserTransportAdapter,
  ClaudeDesktopTransportAdapter,
  CodexTransportAdapter,
  GatewayTransportAdapter,
};

export function createDefaultTransportAdapters(): Map<TargetTransport, TransportAdapter<BridgeTargetConfig>> {
  const adapters: Array<TransportAdapter<any>> = [
    new GatewayTransportAdapter(),
    new BrowserTransportAdapter(),
    new A2ATransportAdapter(),
    new CodexTransportAdapter(),
    new AcpTransportAdapter(),
    new ClaudeDesktopTransportAdapter(),
  ];
  return new Map(adapters.map((adapter) => [adapter.transport, adapter]));
}
