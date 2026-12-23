/**
 * Core types for the Routstr SDK
 * These types are shared across wallet and client modules
 */

/** SHA-256 digests from the SDK's appraisal of the TLS connection that served a reply. */
export interface AttestationMetadata {
  readonly bundle_sha256: string;
  readonly policy_sha256: string;
  readonly channel_spki_sha256: string;
  /** Kind-8428 release approving the image used for this appraisal. */
  readonly release_id?: string;
  /** Signed kind-38421 listing linking this node origin to the release. */
  readonly listing_id?: string;
}

export interface SdkLogger {
  log(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  debug(...args: unknown[]): void;
  child(prefix: string): SdkLogger;
}

function makeConsoleLogger(prefix?: string): SdkLogger {
  const fmt = (args: unknown[]) => (prefix ? [prefix, ...args] : args);
  return {
    log: (...args) => console.log(...fmt(args)),
    warn: (...args) => console.warn(...fmt(args)),
    error: (...args) => console.error(...fmt(args)),
    debug: (...args) => console.log(...fmt(args)),
    child: (p) => makeConsoleLogger(prefix ? `${prefix}:${p}` : p),
  };
}

export const consoleLogger: SdkLogger = makeConsoleLogger();

export const noopLogger: SdkLogger = {
  log: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  child: () => noopLogger,
};

export interface MessageContentType {
  type: "text" | "image_url" | "file";
  text?: string;
  image_url?: {
    url: string;
    storageId?: string;
  };
  file?: {
    url: string;
    name?: string;
    mimeType?: string;
    size?: number;
  };
  hidden?: boolean;
  thinking?: string;
  citations?: string[];
}

export interface Message {
  role: string;
  content: string | MessageContentType[];
  _eventId?: string;
  _prevId?: string;
  _createdAt?: number;
  _modelId?: string;
  satsSpent?: number;
}

export interface TransactionHistory {
  type: "spent" | "mint" | "send" | "import" | "refund";
  amount: number;
  timestamp: number;
  status: "success" | "failed";
  model?: string;
  message?: string;
  balance?: number;
}

export interface ModelPricing {
  prompt: number;
  completion: number;
  request: number;
  image: number;
  /** Output price ceiling for one generated image, when advertised. */
  image_output?: number;
  web_search: number;
  internal_reasoning: number;
  /**
   * Sats per token for prompt tokens served from the upstream cache.
   * Optional: a node with no cache pricing for a route omits the field or
   * sends 0, and 0 means "not announced", not "free" — reading it as free
   * would let that route win every ranking (see client/costEstimate.ts).
   */
  input_cache_read?: number;
  /**
   * Sats per token for prompt tokens written into the upstream cache. Omitted
   * or 0 means "not announced"; a warm request is then billed at the prompt
   * rate for its fresh tokens.
   */
  input_cache_write?: number;
}

export interface ModelSatsPricing extends ModelPricing {
  max_completion_cost: number;
  max_prompt_cost: number;
  max_cost: number;
}

export interface ModelArchitecture {
  modality: string;
  input_modalities: readonly string[];
  output_modalities: readonly string[];
  tokenizer: string;
  instruct_type: string | null;
}

export interface PerRequestLimits {
  readonly prompt_tokens?: number;
  readonly completion_tokens?: number;
  readonly requests_per_minute?: number;
  readonly images_per_minute?: number;
  readonly web_searches_per_minute?: number;
  readonly [key: string]: number | undefined;
}

/**
 * Per-model reasoning metadata, as a node advertises it on `/v1/models`.
 *
 * OpenRouter publishes the flat fields; `effort_map` is the Routstr extension
 * Tinfoil models carry: the caller-facing effort levels a UI offers as keys,
 * the exact spelling the upstream accepts as values (e.g. DeepSeek V4.1 maps
 * `medium` -> `high` and rejects a literal `medium`).
 *
 * `supported_efforts` is *applied*, not merely advertised: routstr-core snaps a
 * requested level onto its members, so it must only ever be published where it
 * is a truthful allowlist. Tinfoil models publish `effort_map` alone — the
 * map's values are the model's spellings for the three coarse levels, not the
 * set of values it accepts, and deriving an allowlist from them rewrote valid
 * plaintext requests (`none` -> `low`, `max` -> `xhigh`).
 */
export interface ModelReasoning {
  mandatory?: boolean | null;
  default_enabled?: boolean | null;
  supported_efforts?: readonly string[] | null;
  default_effort?: string | null;
  supports_max_tokens?: boolean | null;
  effort_map?: Readonly<Record<string, string>> | null;
}

export interface Model {
  id: string;
  name: string;
  created?: number;
  description?: string;
  context_length?: number;
  architecture?: ModelArchitecture;
  pricing?: ModelPricing;
  sats_pricing: ModelSatsPricing;
  per_request_limits?: PerRequestLimits;
  /**
   * Reasoning-effort metadata published by the node. Absent for models without
   * effort levels, and for nodes that do not advertise it yet.
   */
  reasoning?: ModelReasoning | null;
  /**
   * Alternative IDs the provider accepts for this model (OpenRouter-style).
   * Used together with kind 38426 model ID mappings to resolve non-canonical
   * provider IDs to canonical routstr21 model IDs. See core/modelMappings.ts.
   */
  alias_ids?: string[];
  /**
   * Rates (sats per token) of the whole request by its total prompt tokens:
   * each set holds up to and including `up_to_tokens` (null: no upper end).
   * Absent when one set of rates holds for every prompt.
   */
  sats_pricing_tiers?: ReadonlyArray<{
    up_to_tokens?: number | null;
    prompt: number;
    completion: number;
    input_cache_read?: number | null;
    input_cache_write?: number | null;
  }> | null;
  /** Present when the node serves this model in confidential-upstream mode. */
  confidential_upstream?: {
    v: number;
    offer_url: string;
    /** Fee on top of a completed confidential request (msats), when charged. */
    session_fee_msat?: number;
    /** Fee for a session that ends unused (msats, ≥ session_fee_msat). */
    abandon_fee_msat?: number;
    /** Surcharge (percent) on the per-token rates of confidential sessions. */
    rate_surcharge_pct?: number;
  };
}

/**
 * Why the wallet could not assemble a Cashu deposit for a provider, when the
 * cause is not wallet exhaustion.
 *
 * - `rate-limited-mint`: an accepted mint could cover the deposit but is
 *   throttled. This takes precedence over funds on an incompatible mint.
 * - `no-compatible-mint`: a mint outside the provider's advertised set
 *   could cover the deposit but no usable accepted mint could.
 *
 * Neither reason implies that the provider supports Lightning payments.
 */
export type FundingUnavailableReason =
  | "no-compatible-mint"
  | "rate-limited-mint";

/**
 * Result from spending cashu tokens
 */
export interface SpendResult {
  token: string | null;
  status: "success" | "failed";
  balance: number;
  unit?: "sat" | "msat";
  /** Actual mint used to create the token after candidate selection. */
  selectedMintUrl?: string;
  error?: string;
  errorDetails?: {
    required: number;
    available: number;
    maxMintBalance: number;
    maxMintUrl: string;
    /**
     * True when the wallet has funds, but none on a mint the provider
     * accepts (or its accepted mints cannot cover the amount). Callers must
     * fail over rather than report total wallet exhaustion.
     */
    providerMintsShort?: boolean;
    /** Provider whose advertised mints the wallet cannot fund. */
    providerBaseUrl?: string;
    /** Mints the provider advertises as accepted. */
    acceptedMints?: string[];
    /**
     * Set when Cashu funding cannot be assembled for a reason Lightning can
     * solve. See `FundingUnavailableReason`.
     */
    fundingUnavailable?: FundingUnavailableReason;
  };
}

/**
 * Result from refund operations
 */
export interface RefundResult {
  success: boolean;
  refundedAmount?: number;
  message?: string;
  requestId?: string;
  /**
   * True when the refund bailed out before touching the provider, so no
   * wallet mutation happened: no API key to refund, a refused provider-wallet
   * guard, or the recent-use guard. Distinct from a refund that reached the
   * provider and failed. Callers must not treat a skip as a refund attempt —
   * in particular it must not arm or refresh the provider wallet cooldown,
   * which would block the top-up a 402 recovery needs.
   */
  skipped?: boolean;
  /**
   * HTTP status from the provider's refund endpoint when the refund itself
   * failed (e.g. a 500/502/503 from `/v1/wallet/refund`). Undefined when the
   * refund never reached the provider (network/mint errors) or succeeded.
   */
  status?: number;
  /** Structured routstr-core error when the provider returned one. */
  parsedError?: import("./errorTypes").ParsedCoreError;
}

/**
 * Result from top up operations
 */
export interface TopUpResult {
  success: boolean;
  toppedUpAmount?: number;
  message?: string;
  requestId?: string;
  /**
   * True when the wallet cannot fund the deposit from mints the provider
   * accepts. Callers key off this flag and the numbers below, never the
   * wording of `message`.
   */
  insufficientBalance?: boolean;
  /**
   * Set when Cashu funding cannot be assembled for a reason Lightning can
   * solve. Distinct from `providerMintsShort`, which stays true only for the
   * incompatible-mint case. See `FundingUnavailableReason`.
   */
  fundingUnavailable?: FundingUnavailableReason;
  /** True only when the failed top-up token was actually received back. */
  recoveredToken?: boolean;
  /**
   * True when the top-up was refused because a refund claim for this key is
   * unresolved. The key is quarantined from funding until the payout is
   * reclaimed or the node proves nothing is owed.
   */
  refundPending?: boolean;
  /** Structured routstr-core error when the provider returned one. */
  parsedError?: import("./errorTypes").ParsedCoreError;
  /**
   * True when the top-up could not be funded because the target provider
   * accepts none of the wallet's funded mints. Distinct from wallet
   * exhaustion: the caller should try a provider that accepts a funded mint.
   */
  providerMintsShort?: boolean;
  /** Provider the top-up was aimed at (when fundingUnavailable is set). */
  providerBaseUrl?: string;
  /** Mints the target provider accepts (when fundingUnavailable is set). */
  acceptedMints?: string[];
  /** Amount the provider-mint shortfall needed (when fundingUnavailable is set). */
  required?: number;
  /** Total wallet balance available (when fundingUnavailable is set). */
  available?: number;
  /** Largest accepted balance, restricted to throttled mints for a rate limit. */
  maxMintBalance?: number;
  /** Mint URL of `maxMintBalance`. */
  maxMintUrl?: string;
  /**
   * True when Cashu funding was unavailable and a Lightning top-up invoice is
   * open but not confirmed paid yet. The next top-up call can settle it.
   */
  lightningPending?: true;
  /**
   * True when a Lightning fallback was attempted for this Lightning-solvable
   * Cashu shortfall and ended without an open invoice, leaving no payment in
   * flight. The provider could not be funded on either rail, so callers may
   * fail over instead of stopping on a `rate-limited-mint` error.
   */
  lightningFailed?: true;
  /**
   * Sats actually credited by a funding operation, including the legs of a
   * multi-mint deposit that settled before a later leg failed.
   */
  creditedSats?: number;
  /**
   * True when some sats were credited but the operation did not reach its
   * requirement. The credit stays; the caller must not retry the same deposits.
   */
  partial?: true;
}

/**
 * API error verdict for retry logic
 */
export interface APIErrorVerdict {
  retry: boolean;
  reason: string;
  newBaseUrl?: string; // New provider to retry with (for 50X errors)
}

/**
 * Image data from API response
 */
export interface ImageData {
  type: "image_url";
  image_url: {
    url: string;
  };
  index?: number;
}

/**
 * Annotation data from API response
 */
export interface AnnotationData {
  type: "url_citation";
  start_index: number;
  end_index: number;
  url: string;
  title: string;
}

/**
 * Usage statistics from API response
 */
export interface UsageStats {
  total_tokens?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  cost?: number;
  sats_cost?: number;
}

/**
 * Result from streaming response processing
 */
export interface StreamingResult {
  content: string;
  thinking?: string;
  images?: ImageData[];
  usage?: UsageStats;
  model?: string;
  responseId?: string;
  finish_reason?: string;
  citations?: string[];
  annotations?: AnnotationData[];
}

/**
 * Candidate provider for failover
 */
export interface CandidateProvider {
  baseUrl: string;
  model: Model;
  cost: number;
}

/**
 * Mint selection result
 */
export interface MintSelection {
  selectedMintUrl: string | null;
  selectedMintBalance: number;
}

/**
 * Pending token entry
 */
export interface PendingTokenEntry {
  baseUrl: string;
  amount: number;
}

/**
 * Provider information from /v1/info endpoint
 */
export interface ProviderInfo {
  mints?: string[];
  [key: string]: any;
}

/**
 * Model discovery result
 */
export interface ModelDiscoveryResult {
  models: Model[];
  bestById: Map<string, { model: Model; base: string }>;
  totalProcessed: number;
}

/**
 * Mint discovery result
 */
export interface MintDiscoveryResult {
  mintsFromProviders: Record<string, string[]>;
  infoFromProviders: Record<string, ProviderInfo>;
}
