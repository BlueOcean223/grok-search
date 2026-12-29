import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { debugLog } from "./http.js";

/**
 * Cross-command cooldown for Firecrawl quota exhaustion.
 *
 * Firecrawl's keyless tier answers quota exhaustion with HTTP 429, `reason: "credits"` and a
 * `retry_after_seconds` that is hours away (observed 4.5k–80k seconds: it is a rolling daily
 * allowance, not a burst limit). Every later command in that window would otherwise pay the
 * same failed request before falling back, and search extras would keep hitting it too. The
 * state lives in a small file so that the next process can skip Firecrawl outright.
 *
 * Records are keyed by auth mode: a cooldown hit while keyless must not block a run that has
 * since been given an API key.
 */

const FILE_NAME = "firecrawl-cooldown.json";
const DEFAULT_COOLDOWN_MS = 15 * 60 * 1000;
const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000;

function cooldownFilePath(config) {
  return path.join(config.stateDir, FILE_NAME);
}

export async function readFirecrawlCooldown(config) {
  if (!config?.stateDir) return null;
  const filePath = cooldownFilePath(config);
  let record;
  try {
    record = JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") debugLog(config, `cooldown read skipped: ${error.message}`);
    return null;
  }

  const until = Date.parse(record?.until);
  if (!Number.isFinite(until)) return null;
  if (until <= Date.now()) {
    await unlink(filePath).catch(() => {});
    return null;
  }
  return { ...record, until: new Date(until).toISOString() };
}

/** The active cooldown for this auth mode, or null. */
export async function activeFirecrawlCooldown(config, authMode) {
  const record = await readFirecrawlCooldown(config);
  return record && record.auth_mode === authMode ? record : null;
}

export async function recordFirecrawlCooldown(config, { authMode, retryAfterMs, reason } = {}) {
  if (!config?.stateDir) return null;
  const waitMs =
    Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? Math.min(retryAfterMs, MAX_COOLDOWN_MS) : DEFAULT_COOLDOWN_MS;
  const now = Date.now();
  const record = {
    until: new Date(now + waitMs).toISOString(),
    auth_mode: authMode || "keyless",
    reason: reason || "credits",
    hit_at: new Date(now).toISOString(),
  };

  try {
    await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
    await writeFile(cooldownFilePath(config), JSON.stringify(record, null, 2), { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    debugLog(config, `cooldown write skipped: ${error.message}`);
  }
  return record;
}

export async function clearFirecrawlCooldown(config) {
  if (!config?.stateDir) return;
  try {
    await unlink(cooldownFilePath(config));
  } catch (error) {
    if (error.code !== "ENOENT") debugLog(config, `cooldown clear skipped: ${error.message}`);
  }
}

export function cooldownSkipMessage(record) {
  return `cooldown until ${record.until} (${record.reason || "credits"})`;
}

// A relay can reject a still-valid key until the account is topped up. Remember only the
// rejection class and a short expiry, separately for each endpoint and key, never the reply.
const GROK_COOLDOWN_MS = 60_000;

function grokCooldownPath(config) {
  if (!config?.stateDir || !config.grokApiUrl || !config.grokApiKey) return null;
  const fingerprint = createHash("sha256").update(config.grokApiUrl.replace(/\/+$/, "")).update("\0").update(config.grokApiKey).digest("hex");
  return path.join(config.stateDir, `grok-cooldown-${fingerprint}.json`);
}

export async function readGrokCooldown(config) {
  const file = grokCooldownPath(config);
  if (!file) return null;
  let record;
  try {
    record = JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
  if (record?.failure !== "auth" && record?.failure !== "quota") return null;
  if (typeof record.until !== "string") return null;
  const until = Date.parse(record.until);
  const now = Date.now();
  if (!Number.isFinite(until) || until > now + GROK_COOLDOWN_MS) return null;
  if (until <= now) {
    await unlink(file).catch(() => {});
    return null;
  }
  return { failure: record.failure, until: new Date(until).toISOString() };
}

export async function recordGrokCooldown(config, failure) {
  const file = grokCooldownPath(config);
  if (!file) return null;
  const until = new Date(Date.now() + GROK_COOLDOWN_MS).toISOString();
  const temporary = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
    await writeFile(temporary, JSON.stringify({ failure, until }), { flag: "wx", mode: 0o600 });
    await rename(temporary, file);
    return until;
  } catch (error) {
    if (error.code !== "EEXIST") await unlink(temporary).catch(() => {});
    debugLog(config, `Grok cooldown write skipped: ${error.code}`);
    return null;
  }
}

export async function clearGrokCooldown(config) {
  const file = grokCooldownPath(config);
  if (!file) return;
  try {
    await unlink(file);
  } catch (error) {
    if (error.code !== "ENOENT") debugLog(config, `Grok cooldown clear skipped: ${error.code}`);
  }
}
