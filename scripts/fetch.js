#!/usr/bin/env node
import { runCommand } from "./lib/cli.js";
import { FETCH_CACHE_TTL_MS, readFetchCache, rememberFullPath, writeFetchCache } from "./lib/fetch-cache.js";
import { emitText, fitTextToStdoutBudget, runRecordBase, runRecordPath, STDOUT_BUDGET_BYTES, withNotices, writeFullOutput, writeRunRecord } from "./lib/output.js";
import { fetchUrl } from "./lib/providers.js";

const DEFAULT_MAX_CHARS = 12000;
const DEFAULT_CONTEXT = 300;

const OPTIONS = {
  provider: {
    flag: "--provider",
    type: "string",
    default: "auto",
    values: ["auto", "tavily", "firecrawl", "deepseek", "direct"],
    value: "auto|tavily|firecrawl|deepseek|direct",
    help: "auto (default): Direct when the server sends Markdown or another non-HTML\ntype, else Firecrawl Scrape, then Tavily Extract, then Direct's HTML; DeepSeek\nFetch only when Direct got no page text",
  },
  maxChars: {
    flag: "--max-chars",
    type: "int",
    min: 0,
    default: DEFAULT_MAX_CHARS,
    value: "N",
    help: `Characters of text to print (default ${DEFAULT_MAX_CHARS}); the full text goes to content.full_path`,
  },
  offset: { flag: "--offset", type: "int", min: 0, value: "N", help: "Start at character N, to continue a page that was cut" },
  find: { flag: "--find", type: "string", value: "TEXT", help: "Show matches in the full page (literal, case-insensitive); incompatible with --offset" },
  context: { flag: "--context", type: "string", value: "N", help: `Characters on each side of a --find match (default ${DEFAULT_CONTEXT}, minimum 0)` },
  noCache: { flag: "--no-cache", type: "flag", help: `Fetch again even if this URL was fetched in the last ${FETCH_CACHE_TTL_MS / 60000} minutes` },
  deadline: { flag: "--deadline", type: "int", min: 0, value: "SECONDS", config: "deadlineSeconds", help: "Whole-command deadline (default 240; 0 disables)" },
};
const POSITIONAL = { name: "url", type: "url", required: "缺少 URL" };

function finishFetchArgs(args) {
  if (!args.find) {
    if (args.context !== "") throw new Error("--context 必须与 --find 一起使用");
    args.offset ??= 0;
    return;
  }
  if (args.offset != null) throw new Error("--find 不能与 --offset 一起使用");
  if (args.context && (!/^\d+$/.test(args.context) || !Number.isSafeInteger(Number(args.context)))) {
    throw new Error("--context 必须是 >= 0 的整数");
  }
  args.context = args.context ? Number(args.context) : DEFAULT_CONTEXT;
}

// Firecrawl's cost varies by page. X posts and other JS-heavy pages can cost many times
// the 1 credit of an ordinary page, so report high charges to help the agent budget.
const HIGH_CREDITS_THRESHOLD = 10;

/**
 * A deep URL that ends on the site's root page is most likely gone: gov.cn sends removed
 * pages to its home page by script, and on 2026-10-04 Firecrawl returned that home page as
 * an ordinary fetch. Too few redirects are on record to call this an error yet.
 */
function landedOnSiteRoot(requestedUrl, finalUrl) {
  if (!finalUrl) return false;
  try {
    return new URL(finalUrl).pathname === "/" && new URL(requestedUrl).pathname !== "/";
  } catch {
    return false;
  }
}

/** Warnings that say the text is not what was asked for; they also open content.text. */
function contentNotices(args, result) {
  const notices = [...(result.notices || [])];
  if (result.ok && result.redirected && landedOnSiteRoot(args.url, result.final_url)) {
    notices.push(
      `The page redirected to the site's home page (${result.final_url}); the requested page probably no longer exists, and the text below is that home page.`
    );
  }
  return notices;
}

function publicResult(args, result, durationMs, notices) {
  const ok = Boolean(result.ok);
  const warnings = [...(result.warnings || []), ...notices];
  if (Number.isFinite(result.credits_used) && result.credits_used >= HIGH_CREDITS_THRESHOLD) {
    warnings.push(
      `Firecrawl used ${result.credits_used} credits on this page (an ordinary page costs 1); a few such fetches use up the keyless tier's daily allowance. For X posts prefer Direct.`
    );
  }
  const fetchedAt = new Date().toISOString();
  const diagnostics = {
    provider: result.provider,
    ...(result.auth_mode ? { firecrawl_auth_mode: result.auth_mode } : {}),
    ...(result.cache ? { cache: result.cache } : {}),
    warnings,
    provider_attempts: result.tried || [],
    options: {
      provider: args.provider,
      max_chars: args.maxChars,
      ...(args.find ? { find: args.find, context: args.context } : { offset: args.offset }),
      no_cache: args.noCache,
    },
    duration_ms: durationMs,
    fetched_at: fetchedAt,
  };

  if (!ok) {
    const error = {
      message: result.error || "提取失败: 所有提取服务均未能获取内容",
      code: "FETCH_ERROR",
    };
    if (result.error_preview != null) error.preview = result.error_preview;

    return {
      error,
      diagnostics,
    };
  }

  return {
    url: args.url,
    final_url: result.final_url || args.url,
    redirected: Boolean(result.redirected),
    metadata: result.metadata || {},
    // Filled by emitContent once the diagnostics it must fit beside are complete.
    content: null,
    diagnostics,
  };
}

/**
 * Where the rest of a cut page is. Agents asked for a larger --max-chars to see past a preview
 * (a CrowdStrike post whose first 29,618 characters were navigation, 2026-10-08), printing the
 * start again; --offset continues from the cut, and the cache makes it free. `cacheMinutes` is
 * how long the cached copy has left; the line names the cache only while one is there.
 */
function continueNotice(content, shownChars, cacheMinutes) {
  const end = content.offset + shownChars;
  if (end >= content.original_chars) return null;
  const cached = cacheMinutes >= 1 ? ` (cached for ${cacheMinutes} minutes)` : "";
  return `Showing characters ${content.offset}–${end} of ${content.original_chars}. For the rest, rerun with --offset ${end}${cached} or read ${content.full_path}.`;
}

// Context counts Unicode code points. Keep indices in the original string so case folding
// (for example, lowercasing İ adds a combining mark) never shifts a window.
function contextStart(text, index, count) {
  while (index > 0 && count-- > 0) {
    index--;
    if (index > 0 && text.codePointAt(index - 1) > 0xffff) index--;
  }
  return index;
}

function contextEnd(text, index, count) {
  while (index < text.length && count-- > 0) index += text.codePointAt(index) > 0xffff ? 2 : 1;
  return index;
}

// Reserve the first match, split the rest evenly and give unused context to the other
// side. Offsets are UTF-16 units, so move cuts inward if they split a surrogate pair.
function matchWindow(text, start, stop, hit, width, room) {
  if (room < width) return { shown: "", offset: 0 };
  let left = Math.max(start, Math.min(stop - room, hit - Math.floor((room - width) / 2)));
  let right = Math.min(stop, left + room);
  if (text.codePointAt(left - 1) > 0xffff) left++;
  if (text.codePointAt(right - 1) > 0xffff) right--;
  return { shown: text.slice(left, right), offset: hit - left };
}

function findExcerpts(text, { find, context, maxChars }) {
  const literal = new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  const limit = Math.min(maxChars, STDOUT_BUDGET_BYTES);
  let matches = 0;
  let excerpts = "";
  let truncated = false;
  let start = 0;
  let end = 0;
  let windowHit = 0;
  let firstOffset = 0;
  function appendWindow(stop) {
    const separator = excerpts ? "\n\n…\n\n" : "";
    const room = limit - excerpts.length - separator.length;
    const { shown, offset } = matchWindow(text, start, stop, windowHit, find.length, room);
    if (!excerpts) firstOffset = offset;
    if (shown) excerpts += separator + shown;
    truncated = shown.length < stop - start;
  }

  // Keep only the open window and a bounded preview. Dense matches extend the window
  // without walking the same context over and over, even for a page of one repeated letter.
  while (literal.test(text)) {
    matches++;
    if (truncated) continue;
    const index = literal.lastIndex - find.length;
    if (matches === 1) {
      windowHit = index;
      start = contextStart(text, index, context);
    } else if (index - end > 2 * context) {
      const right = contextEnd(text, end, context);
      const left = contextStart(text, index, context);
      if (right < left) {
        appendWindow(right);
        windowHit = index;
        start = left;
      }
    }
    end = literal.lastIndex;
  }
  if (matches && !truncated) appendWindow(contextEnd(text, end, context));
  return { excerpts, matches, truncated, firstOffset };
}

async function emitMatches(config, output, args, result, notices, file) {
  const text = result.content || "";
  const { excerpts, matches, truncated, firstOffset } = findExcerpts(text, args);
  const content = {
    text: excerpts,
    match_count: matches,
    chars: excerpts.length,
    original_chars: text.length,
    truncated,
    full_path: result.full_path ?? (await writeFullOutput(config, { ...file, content: text })),
  };
  output.content = content;
  const lead = [...notices, matches ? `${matches} ${matches === 1 ? "match" : "matches"} in the full page. Showing excerpts.` : "No matches found in the full page."];
  const compose = (shown) => {
    content.chars = shown.length;
    const tail = content.truncated ? [`Excerpts cut short. Read the full page at ${content.full_path}.`] : [];
    return withNotices(shown, { lead, tail });
  };
  await fitTextToStdoutBudget(output, content, "text", () => {
    content.truncated = true;
    output.diagnostics.warnings.push(`content.text was cut to keep the whole output under ${STDOUT_BUDGET_BYTES / 1024}KB; content.full_path has the full page.`);
  }, {
    compose,
    cut: (room) => matchWindow(excerpts, 0, excerpts.length, firstOffset, args.find.length, room).shown,
  });
}

/**
 * content.text for stdout: `--max-chars` characters from `--offset`, the notices that change how to
 * read it, and the whole JSON within the stdout budget. `content.chars` counts the page text shown,
 * not the notices. `cachedAt` is when the cached copy of this text was stored, null when there is none.
 */
async function emitContent(config, output, args, result, notices, cachedAt) {
  const file = { kind: "fetch", provider: result.provider, label: output.final_url, extension: "md" };
  if (args.find) return emitMatches(config, output, args, result, notices, file);
  const cacheMinutes = cachedAt ? Math.round((Date.parse(cachedAt) + FETCH_CACHE_TTL_MS - Date.now()) / 60000) : 0;
  const warn = (message) => {
    output.diagnostics.warnings.push(message);
    return message;
  };
  await emitText(config, output, "content", {
    text: result.content || "",
    maxChars: args.maxChars,
    offset: args.offset,
    fullPath: result.full_path ?? null,
    file,
    lead: (content) => [
      ...notices,
      ...(args.offset > content.original_chars
        ? [warn(`--offset ${args.offset} is past the end of the text, which has ${content.original_chars} characters.`)]
        : []),
      // Offsets count characters of one copy of the page. A new fetch (the cached copy expired, or
      // auto went to another provider this time) may hold different text.
      ...(args.offset > 0 && !result.cache
        ? [
            warn(
              `This is a new fetch of the page, not the cached copy an earlier --offset hint referred to; if the text changed, --offset ${args.offset} does not continue where that fetch stopped.`
            ),
          ]
        : []),
    ],
    tail: (shown, content) => [continueNotice(content, shown.length, cacheMinutes)].filter(Boolean),
    cutWarning: `content.text was cut to keep the whole output under ${STDOUT_BUDGET_BYTES / 1024}KB (agent shell tools cut longer output); its last line gives the --offset to continue from, and content.full_path has the full text.`,
  });
}

/** Durable copy of this fetch: full text (not the preview), metadata, every provider tried. */
function runRecord(config, args, output, result) {
  return {
    ...runRecordBase("fetch", config, output.diagnostics.fetched_at),
    url: args?.url ?? null,
    final_url: output.final_url ?? null,
    redirected: Boolean(output.redirected),
    options: output.diagnostics.options ?? null,
    provider: output.diagnostics.provider ?? null,
    metadata: output.metadata ?? {},
    content: result?.ok ? result.content || "" : null,
    // What stdout carried of it: the preview length and, when cut, where the full text went.
    printed_content: output.content
      ? {
          ...(args.find ? { match_count: output.content.match_count } : { offset: output.content.offset }),
          chars: output.content.chars,
          truncated: output.content.truncated,
          full_path: output.content.full_path,
        }
      : null,
    provider_attempts: output.diagnostics.provider_attempts,
    warnings: output.diagnostics.warnings,
    diagnostics: output.diagnostics,
    error: output.error ?? null,
  };
}

async function fetchCommand(args, config) {
  const startedAtMs = Date.now();
  const cached = args.noCache ? null : await readFetchCache(config, args.url, args.provider);
  const result = cached ?? (await fetchUrl(args.url, config, { provider: args.provider }));
  const cachedAt = cached ? cached.cache.fetched_at : await writeFetchCache(config, args.url, args.provider, result);
  const notices = contentNotices(args, result);
  const output = publicResult(args, result, Date.now() - startedAtMs, notices);
  const runPath = runRecordPath(config, { kind: "fetch", label: result.final_url || args.url });
  if (runPath) output.diagnostics.run_path = runPath;
  if (result.ok) await emitContent(config, output, args, result, notices, cachedAt);
  if (output.content?.full_path && !result.full_path) await rememberFullPath(config, args.url, cachedAt, output.content.full_path);
  if (!(await writeRunRecord(config, { at: runPath, record: runRecord(config, args, output, result) }))) {
    delete output.diagnostics.run_path;
  }
  return output;
}

await runCommand({
  kind: "fetch",
  options: OPTIONS,
  positional: POSITIONAL,
  finish: finishFetchArgs,
  intro: "Fetch a web page as readable text/Markdown.",
  environment: `  FIRECRAWL_API_KEY    Optional Firecrawl key; keyless works without it
  FIRECRAWL_API_URL    Default: https://api.firecrawl.dev/v2
  TAVILY_API_KEY       Tavily key for the second extractor
  TAVILY_API_URL       Default: https://api.tavily.com
  DEEPSEEK_API_KEY     DeepSeek key for the last resort when Direct gets no page text
  DEEPSEEK_API_URL     Default: https://api.deepseek.com
  GROK_DEADLINE_SECONDS
                       Optional whole-command deadline; default 240, 0 disables
  GROK_OUTPUT_DIR      Optional directory for full content when preview is truncated
  GROK_RETRY_*         Retry tuning shared with grok-search scripts`,
  label: (args) => args.url,
  errorRecord: (config, args, output) => runRecord(config, args, output, null),
  run: fetchCommand,
});
