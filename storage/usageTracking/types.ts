import type { AttestationMetadata } from "../../core/types";

export interface UsageTrackingEntry {
  id: string;
  timestamp: number;
  modelId: string;
  baseUrl: string;
  /** Node identity (npub) that served the request, when known. Grouping by
   *  this follows a node across a domain change; `baseUrl` is the transport. */
  nodeId?: string;
  requestId: string;
  nodeRequestId?: string;
  upstreamResponseId?: string;
  /** SDK-verified TLS appraisal for this reply; absent for ordinary transport. */
  attestation?: AttestationMetadata;
  cost: number;
  satsCost: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  client?: string;
  sessionId?: string;
  tags?: string[];
  /** Upstream provider/route that handled the request (e.g. "openrouter:openrouter:Anthropic"). */
  provider?: string;
  /** Detailed cost breakdown from the upstream `cost` object. */
  baseMsats?: number;
  inputMsats?: number;
  outputMsats?: number;
  totalMsats?: number;
  totalUsd?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheReadMsats?: number;
  cacheCreationMsats?: number;
  remainingBalanceMsats?: number;
  /** Images an image endpoint returned and billed (`X-Routstr-Image-Count`). */
  outputImages?: number;
}
