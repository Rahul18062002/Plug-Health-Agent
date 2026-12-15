/** Fixed limits the code enforces around the agent (the agent decides everything else). */
export const LIMITS = {
  /** Plugs ranked 1–20 by runs are tier 1, 21–100 tier 2, the rest tier 3. */
  tier1MaxRank: 20,
  tier2MaxRank: 100,
  /** Most redacted failed-run samples one tool call returns. */
  maxLogSamples: 3,
  /** Most bytes of JSON a tool returns to the model. */
  maxToolResultBytes: 12_000,
  /** Longest memory note. */
  maxMemoryNoteChars: 2_000,
  /** read_memory / list_memory_keys result caps. */
  maxMemoryRead: 20,
  maxMemoryKeys: 200,
  /** get_plug_analytics range and get_plug_history days. */
  maxAnalyticsRangeDays: 31,
  maxHistoryDays: 30,
  /** Longest Slack message the agent may post. */
  maxSlackChars: 3_500,
  /** Follow-up messages on the same thread when the agent stops before posting the summary. */
  maxFollowups: 2,
  /** Minutes to wait for the webhook before reading the thread history instead. */
  webhookFallbackMinutes: 30,
} as const
