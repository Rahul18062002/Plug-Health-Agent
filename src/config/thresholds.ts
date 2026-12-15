/** Every number the pipeline and the classifier use, in one place. */
export const THRESHOLDS = {
  /** A version is a candidate when it has at least this many errors yesterday ... */
  candidateMinErrors: 20,
  /** ... and at least this error rate (0–1). */
  candidateMinErrorRate: 0.2,
  /** Spiking: error rate at least this many times the baseline. */
  spikeMultiplier: 2,
  /** Old version: the current version counts as healthy below this error rate. */
  currentVersionHealthyRate: 0.2,
  /** Customer auth: at least this share of errors are 401/403 ... */
  authShare: 0.8,
  /** ... unless spiking with at least this many orgs. */
  authOutageMinOrgs: 5,
  /** Rate limit: at least this share of errors are 429. */
  rateLimitShare: 0.5,
  /** Red issues need at least this many affected orgs. */
  redMinOrgs: 3,
  /** Of a red issue's errors, at least this share 5xx makes it an app outage. */
  outage5xxShare: 0.5,
  /** An open issue gets an escalation reply when its rate rose by at least this fraction since the last alert. */
  escalationRise: 0.5,
  /** Days in the baseline window before "yesterday". */
  baselineDays: 7,
  /** Days of plug-list usage (endpoint a). */
  plugListDays: 7,
  /** Tier boundaries by run rank. */
  tier1MaxRank: 20,
  tier2MaxRank: 100,
  /** Investigator: tool calls allowed per investigation. */
  maxToolCallsPerInvestigation: 8,
  /** Investigator: redacted log samples per tool call. */
  maxLogSamples: 3,
} as const

export const MODELS = {
  /** Judgement across evidence, with tools. */
  investigator: 'gtwy:reasoning',
  /** Short digest summary line. */
  digest: 'gtwy:summarization:fast',
} as const
