// Default model for subagents, regardless of the parent session's model.
// Change this constant (or pass `model` per call) to switch models.
export const DEFAULT_MODEL = "opencode-go/deepseek-v4.1-flash";

export const CODEMODE_SCRIPT_MAX_CHARS = 20_000;
export const STDERR_TAIL_CHARS = 4_096;
export const STDERR_BUFFER_CHARS = 16_384;
export const MAX_STORED_TOP_LEVEL_CALLS = 500;
export const MAX_STORED_INNER_PER_CODEMODE = 256;
export const UPDATE_THROTTLE_MS = 200;
export const EXIT_DRAIN_TIMEOUT_MS = 1_500;
// Kill escalation watchdog fires at 3s; finalize as a fallback shortly after it.
export const ABORT_KILL_TIMEOUT_MS = 3_500;
export const REPORT_TMP_PREFIX = "pi-subagent-report-";
export const REPORT_TMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
