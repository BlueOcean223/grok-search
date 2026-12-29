#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { applyConfigDefaults, parseArgv } from "../scripts/lib/cli.js";
import { grokSearchResult } from "../scripts/lib/grok-responses.js";
import { runSearch, SEARCH_OPTIONS, SEARCH_POSITIONAL } from "../scripts/lib/search.js";

// runSearch through its own interface: parsed args with their config defaults applied, a config,
// and the Grok channel as a fake. The fake runs the real parser over a fixture body, so the result
// has the shape searchGrokResponses returns; only the HTTP request is left out.

const outputDir = await mkdtemp(path.join(tmpdir(), "grok-search-test-output-"));
const stateDir = await mkdtemp(path.join(tmpdir(), "grok-search-test-state-"));

const config = {
  grokApiUrl: "http://127.0.0.1:9/v1",
  grokApiKey: "k",
  apiProvider: "xai",
  grokModel: "grok-4.3",
  responsesMaxTurns: 3,
  responsesReasoningEffort: "low",
  responsesParallelToolCalls: null,
  responsesAllowedDomains: [],
  responsesExcludedDomains: [],
  responsesSearchSource: "",
  responsesAllowedXHandles: [],
  responsesExcludedXHandles: [],
  responsesXImageUnderstanding: false,
  responsesXVideoUnderstanding: false,
  responsesOpenRouterEngine: "auto",
  sourceChars: 400,
  maxSources: 12,
  deadlineSeconds: 240,
  outputDir,
  stateDir,
  outputRetentionDays: 30,
  runLog: true,
  debugRaw: false,
  debug: false,
};

const baseArgs = applyConfigDefaults({
  query: "node release",
  platform: "",
  model: "",
  sourceChars: null,
  maxSources: null,
  fullSources: false,
  maxChars: 30000,
  deadline: null,
  responsesMaxTurns: null,
  responsesReasoningEffort: "",
  responsesParallelToolCalls: null,
  responsesAllowedDomains: null,
  responsesExcludedDomains: null,
  searchSource: "",
  responsesAllowedXHandles: null,
  responsesExcludedXHandles: null,
  xFromDate: "",
  xToDate: "",
  xImageUnderstanding: null,
  xVideoUnderstanding: null,
  responsesOpenRouterEngine: "",
  instructions: "",
}, SEARCH_OPTIONS, config);

const responsesBody = {
  model: "grok-4.3",
  output: [
    { type: "web_search_call", status: "completed", action: { type: "search", query: "node release" } },
    { type: "web_search_call", status: "completed", action: { type: "open_page", url: "https://nodejs.org/en/blog/release/v24.0.0" } },
    {
      type: "message",
      content: [
        {
          type: "output_text",
          text: "<!-- answer -->\nNode 24 is current, per [the release post](https://nodejs.org/en/blog/release/v24.0.0).",
          annotations: [
            { type: "url_citation", url: "https://nodejs.org/en/blog/release/v24.0.0", title: "1", start_index: 20, end_index: 40 },
            { type: "url_citation", url: "https://github.com/nodejs/node/releases", title: "https://github.com/nodejs/node/releases", start_index: 0, end_index: 0 },
          ],
        },
      ],
    },
  ],
  usage: { input_tokens: 10, output_tokens: 20, cost_in_usd_ticks: 50_000_000, server_side_tool_usage_details: { web_search_calls: 2 } },
};

const grokFromFixture = (body) => async (query, options, cfg) => grokSearchResult(body, options, cfg, { requests: 1 });
// The ordinary path: Grok's answer, its cards, the run record.
{
  const output = await runSearch(baseArgs, config, { grok: grokFromFixture(responsesBody) });
  assert.equal(output.query, "node release");
  assert.equal(output.model, "grok-4.3");
  assert.match(output.answer.text, /^Node 24 is current/);
  assert.equal(output.answer.truncated, false);

  const urls = output.sources.items.map((item) => item.url);
  assert.deepEqual(urls, ["https://nodejs.org/en/blog/release/v24.0.0", "https://github.com/nodejs/node/releases"]);
  const release = output.sources.items[0];
  assert.equal(release.source_type, "citation");
  assert.equal(release.opened, true);
  assert.equal(release.title, "the release post");
  // The GitHub listing was only listed by Grok, with the URL for a title: a bare card.
  const releases = output.sources.items[1];
  assert.equal(releases.source_type, "searched");
  assert.equal(releases.title, undefined);
  assert.deepEqual({ returned: output.sources.returned, total: output.sources.total, omitted: output.sources.omitted }, { returned: 2, total: 2, omitted: 0 });

  const diagnostics = output.diagnostics;
  assert.equal(diagnostics.grok_endpoint, "responses");
  assert.equal(diagnostics.cost_usd, 0.005);
  assert.equal(diagnostics.responses_web_search_calls, 2);
  assert.deepEqual(diagnostics.responses_tool_calls, { total: 2, upstream: { web: 2, x: 0 }, trace: { web: 2, x: 0 }, by_action: { search: 1, open_page: 1 } });
  assert.deepEqual(diagnostics.search_budget, {
    prompt_total: 6,
    prompt_x: 0,
    used_web: 2,
    used_x: 0,
    used_total: 2,
    used_searches: 1,
    used_x_searches: 0,
    exceeded: false,
    enforced: false,
  });
  assert.deepEqual(
    diagnostics.provider_attempts.map((attempt) => [attempt.provider, attempt.ok, attempt.count]),
    [["grok-responses:xai", true, 2]]
  );
  assert.equal(diagnostics.options.search_source, "web");
  assert.equal(Object.hasOwn(diagnostics.options, "extra"), false);
  assert.deepEqual(diagnostics.warnings, []);

  const record = JSON.parse(await readFile(output.sources.raw_path, "utf8"));
  assert.equal(record.kind, "search");
  assert.equal(record.schema_version, 3);
  assert.equal(record.answer, output.answer.text);
  assert.equal(record.sources.grok.length, 2);
  assert.equal(record.sources.items.length, 2);
  assert.equal(Object.hasOwn(record.sources, "extra"), false);
  assert.equal(record.grok_tool_calls.length, 2);
  assert.deepEqual(record.printed_answer, { chars: output.answer.chars, truncated: false, full_path: null });
  assert.equal(record.error, null);
}

const failing = (status, message, fields = {}) => async () => {
  throw Object.assign(new Error(message), { status, requests: 1, ...fields });
};

// Neither a burst limit nor a denial specific to a route or model locks out the next request.
{
  await assert.rejects(runSearch(baseArgs, config, { grok: failing(429, "HTTP 429: slow down") }), (error) => {
    assert.equal(error.code, "GROK_RATE_LIMITED");
    assert.equal(error.message, "Grok Responses 触发限流: HTTP 429: slow down");
    assert.deepEqual(error.diagnostics.grok_error, { code: "RATE_LIMITED", message: "HTTP 429: slow down" });
    assert.match(error.diagnostics.warnings[0], /rate limited/);
    return true;
  });
  await assert.rejects(runSearch(baseArgs, config, { grok: failing(403, "HTTP 403: insufficient permissions") }), (error) => {
    assert.equal(error.message, "HTTP 403: insufficient permissions");
    assert.equal(error.diagnostics.grok_error, undefined);
    return true;
  });
  await assert.rejects(runSearch(baseArgs, config, { grok: failing(524, "HTTP 524: timeout") }), (error) => {
    assert.equal(error.message, "HTTP 524: timeout");
    assert.match(error.diagnostics.warnings[0], /Responses search failed: HTTP 524/);
    return true;
  });
}

// A relay can report an empty account as "Invalid token". A top-up with the same key can fix it.
{
  const cfg = { ...config, stateDir: path.join(stateDir, "relay"), grokApiKey: "test-private-key" };
  const success = grokFromFixture(responsesBody);
  let calls = 0;
  const grok = async (...args) => {
    calls++;
    if (calls === 1) throw Object.assign(new Error(`HTTP 401: Invalid token ${cfg.grokApiKey}`), { status: 401, requests: 1 });
    return success(...args);
  };
  const before = Date.now();
  let until;
  await assert.rejects(runSearch(baseArgs, cfg, { grok }), (error) => {
    assert.equal(error.code, "GROK_AUTH_FAILED");
    assert.match(error.message, /HTTP 401/);
    assert.match(error.message, /GROK_API_KEY/);
    assert.match(error.message, /GROK_API_URL/);
    assert.match(error.diagnostics.warnings[0], /relay.*balance/i);
    assert.equal(error.diagnostics.grok_error.code, "AUTH_FAILED");
    assert.equal(error.diagnostics.provider_attempts[0].requests, 1);
    assert.ok(!`${error.message}${JSON.stringify(error.diagnostics)}`.includes(cfg.grokApiKey));
    until = error.diagnostics.grok_error.cooldown_until;
    assert.ok(Date.parse(until) >= before + 60_000 && Date.parse(until) <= Date.now() + 60_000);
    return true;
  });
  const [name] = await readdir(cfg.stateDir);
  const file = path.join(cfg.stateDir, name);
  const stored = await readFile(file, "utf8");
  if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
  for (const value of [cfg.grokApiKey, cfg.grokApiUrl, "Invalid token", baseArgs.query]) assert.ok(!`${name}${stored}`.includes(value));

  // A different identity gets through, but its success cannot reset the first identity.
  await runSearch(baseArgs, { ...cfg, grokApiKey: "new-key" }, { grok: success });
  await runSearch(baseArgs, { ...cfg, grokApiUrl: "https://other.example/v1" }, { grok: success });
  await assert.rejects(runSearch({ ...baseArgs, query: "another query", searchSource: "x" }, { ...cfg }, { grok }), (error) => {
    assert.equal(error.code, "GROK_AUTH_FAILED");
    assert.equal(error.diagnostics.grok_error.code, "AUTH_FAILED");
    assert.equal(error.diagnostics.grok_error.cooldown_until, until);
    assert.ok(error.message.includes(until));
    assert.match(error.message, /--retry-now/);
    const [attempt] = error.diagnostics.provider_attempts;
    assert.equal(attempt.skipped, true);
    assert.equal(attempt.requests, 0);
    assert.equal(attempt.ok, false);
    return true;
  });
  assert.equal(calls, 1);
  assert.equal(await readFile(file, "utf8"), stored);

  const retry = parseArgv(["--retry-now", "node release"], { options: SEARCH_OPTIONS, positional: SEARCH_POSITIONAL });
  const recovered = await runSearch(applyConfigDefaults(retry, SEARCH_OPTIONS, cfg), cfg, { grok });
  assert.equal(recovered.diagnostics.provider_attempts[0].requests, 1);
  assert.equal(calls, 2);
  await runSearch(baseArgs, cfg, { grok });
  assert.equal(calls, 3);
}

// Explicit account and payment signals take precedence over the HTTP status.
for (const [index, [status, message, fields]] of [
  [401, "HTTP 401: insufficient balance"],
  [401, "HTTP 401: rejected", { upstreamMessage: "账户余额不足" }],
  [402, "HTTP 402: payment required"],
  [403, "HTTP 403: access denied", { upstreamCode: "insufficient_quota" }],
  [403, "HTTP 403: insufficient credits"],
  [429, "HTTP 429: credits exhausted", { requests: 2 }],
  [429, "HTTP 429: too many requests", { upstreamCode: "credits" }],
].entries()) {
  const cfg = { ...config, stateDir: path.join(stateDir, `quota-${index}`) };
  await assert.rejects(runSearch(baseArgs, cfg, { grok: failing(status, message, fields) }), (error) => {
    assert.equal(error.code, "GROK_QUOTA_EXHAUSTED");
    assert.equal(error.diagnostics.grok_error.code, "QUOTA_EXHAUSTED");
    assert.equal(error.diagnostics.options.search_source, "web");
    const [attempt] = error.diagnostics.provider_attempts;
    assert.equal(attempt.provider, "grok-responses:xai");
    assert.equal(attempt.ok, false);
    assert.equal(attempt.requests, fields?.requests ?? 1);
    return true;
  });
  await assert.rejects(runSearch(baseArgs, cfg, { grok: grokFromFixture(responsesBody) }), (error) => {
    assert.equal(error.code, "GROK_QUOTA_EXHAUSTED");
    assert.equal(error.diagnostics.provider_attempts[0].requests, 0);
    assert.equal(error.diagnostics.provider_attempts[0].skipped, true);
    return true;
  });
}

// Expired, damaged, or inaccessible local state must not cost a search. No waiting for expiry.
{
  const cfg = { ...config, stateDir: path.join(stateDir, "expiry") };
  const success = { grok: grokFromFixture(responsesBody) };
  const denied = { grok: failing(401, "HTTP 401: insufficient permissions") };
  await assert.rejects(runSearch(baseArgs, cfg, denied), { code: "GROK_AUTH_FAILED" });
  const [name] = await readdir(cfg.stateDir);
  const file = path.join(cfg.stateDir, name);
  const record = JSON.parse(await readFile(file, "utf8"));
  for (const text of [JSON.stringify({ ...record, until: new Date(0).toISOString() }), "{broken", JSON.stringify({ ...record, until: "9999-01-01T00:00:00.000Z" })]) {
    await writeFile(file, text);
    const result = await runSearch(baseArgs, cfg, success);
    assert.equal(result.diagnostics.provider_attempts[0].requests, 1);
  }
  for (const unavailable of [undefined, file]) {
    const noState = { ...cfg, stateDir: unavailable };
    await assert.rejects(runSearch(baseArgs, noState, denied), (error) => {
      assert.equal(error.code, "GROK_AUTH_FAILED");
      assert.equal(error.diagnostics.grok_error.cooldown_until, undefined);
      return true;
    });
    await runSearch(baseArgs, noState, success);
  }
}

// An empty answer is an error that keeps what the call measured: usage, cost, the served model.
{
  const empty = { ...responsesBody, output: responsesBody.output.slice(0, 2) };
  await assert.rejects(runSearch(baseArgs, config, { grok: grokFromFixture(empty) }), (error) => {
    assert.equal(error.code, "GROK_RESPONSES_EMPTY");
    assert.equal(error.diagnostics.cost_usd, 0.005);
    assert.equal(error.diagnostics.responses_model, "grok-4.3");
    assert.equal(error.diagnostics.responses_tool_calls.total, 2);
    assert.ok(error.diagnostics.warnings.includes("Responses returned no output text."));
    assert.ok(error.diagnostics.warnings.some((warning) => /Responses search failed/.test(warning)));
    return true;
  });
}

// The X prompt budget shows in the diagnostics of an X search.
{
  const output = await runSearch({ ...baseArgs, searchSource: "x" }, config, { grok: grokFromFixture(responsesBody) });
  assert.equal(output.diagnostics.search_budget.prompt_x, 4);
}

// An X search that read no posts under a date window or a handle list says so: the filter, not
// the search, is the likely reason (@nodejs's last post was 2026-08-27; --x-from-date 2026-09-01
// read nothing on 2026-10-11).
{
  const xUsage = (fetched) => ({ ...responsesBody, usage: { ...responsesBody.usage, server_side_tool_usage_details: { x_search_calls: 3, x_posts_fetched: fetched } } });
  const run = (args, body) => runSearch({ ...baseArgs, searchSource: "x", ...args }, config, { grok: grokFromFixture(body) });
  const filterWarnings = (output) => output.diagnostics.warnings.filter((line) => line.startsWith("X search read no posts"));

  assert.deepEqual(filterWarnings(await run({ xFromDate: "2026-09-01" }, xUsage(0))), [
    "X search read no posts under --x-from-date 2026-09-01; the accounts may have nothing there. Widen the dates or drop the handle filter and retry.",
  ]);
  assert.match(filterWarnings(await run({ xToDate: "2026-09-30", responsesAllowedXHandles: ["nodejs"] }, xUsage(0)))[0], /--x-to-date 2026-09-30 --responses-allowed-x-handles nodejs;/);
  // Posts were read, no filter was set, or the relay reports no usage details: nothing to say.
  assert.deepEqual(filterWarnings(await run({ xFromDate: "2026-09-01" }, xUsage(4))), []);
  assert.deepEqual(filterWarnings(await run({}, xUsage(0))), []);
  assert.deepEqual(filterWarnings(await run({ xFromDate: "2026-09-01" }, responsesBody)), []);
}

await rm(outputDir, { recursive: true, force: true });
await rm(stateDir, { recursive: true, force: true });
console.log("search fixtures ok");
