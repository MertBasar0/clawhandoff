import {
  observeClaudeDesignTask,
  type ClaudeDesignObservationResult,
  type ClaudeDesignSendRequest,
} from "../claude-design-session.js";
import type { ClaudeDesktopTargetConfig } from "../claude-design-types.js";
import type { ArtifactVerifier } from "./types.js";

export interface ClaudeDesignArtifactVerifyInput {
  target: ClaudeDesktopTargetConfig;
  request: ClaudeDesignSendRequest;
  observerWaitExpired?: boolean;
  configPath?: string;
}

export class ClaudeDesignArtifactVerifier
  implements ArtifactVerifier<ClaudeDesignArtifactVerifyInput, ClaudeDesignObservationResult>
{
  readonly kind = "claude-design" as const;

  async verify(input: ClaudeDesignArtifactVerifyInput): Promise<ClaudeDesignObservationResult> {
    return await observeClaudeDesignTask(input.target, input.request, {
      observerWaitExpired: input.observerWaitExpired,
      configPath: input.configPath,
    });
  }
}
