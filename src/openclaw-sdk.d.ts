declare module "openclaw/plugin-sdk/file-access-runtime" {
  export function isPathStrictlyInside(root: string, target: string): boolean;
}

declare module "openclaw/plugin-sdk/memory-core-host-runtime-core" {
  export function readMemoryArtifactProvenance(params: {
    workspaceDir: string;
    relativePath: string;
  }): Promise<{ fileHash: string; originClass: "agent" | "untrusted"; observedAt: number } | undefined>;
}

// The installed host ships these JS exports without the matching declaration barrel.
declare module "openclaw/plugin-sdk/session-visibility" {
  import type { OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
  type Visibility = "self" | "tree" | "agent" | "all";
  export function createAgentToAgentPolicy(cfg: OpenClawConfig): {
    enabled: boolean; isAllowed: (requester: string, target: string) => boolean;
  };
  export function resolveEffectiveSessionToolsVisibility(params: { cfg: OpenClawConfig; sandboxed: boolean }): Visibility;
  export function resolveSandboxSessionToolsVisibility(cfg: OpenClawConfig): "spawned" | "all";
  export function createSessionVisibilityRowChecker(params: {
    action: "history"; requesterAgentId: string; requesterSessionKey: string; mainSessionKey?: string;
    visibility: Visibility; a2aPolicy: ReturnType<typeof createAgentToAgentPolicy>;
  }): {
    check(row: { key: string; agentId?: string; childOwnerSessionKeys?: readonly string[] }):
      { allowed: boolean };
  };
}
