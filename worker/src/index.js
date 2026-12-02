/**
 * Shared progress relay for the Frontend Tasks Dashboard.
 *
 *   GET /progress  -> { completedTasks, updatedAt, version }
 *   PUT /progress  <- { completedTasks: [...], baseVersion: "<version from GET>" }
 *                  -> 200 with the saved state
 *                  -> 409 with { error: "conflict", current: {...} } when the file changed since baseVersion
 *
 * The GitHub token is read from the Worker secret GITHUB_TOKEN and is never
 * returned to clients or written to logs. Only progress.json is touched.
 */
import TASK_IDS from "./task-ids.js";

const VALID_IDS = new Set(TASK_IDS);
const ORDER = new Map(TASK_IDS.map((id, index) => [id, index]));
const MAX_BODY_BYTES = 16 * 1024;
const COMMIT_MESSAGE = "Update shared frontend task progress";

const BASE_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "Vary": "Origin",
  "X-Content-Type-Options": "nosniff",
};

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch (err) {
      // Log only the error name: never the request, headers, or token.
      console.error("unhandled error:", err && err.name);
      return toResponse(result(500, { error: "internal_error", message: "Unexpected server error." }), {});
    }
  },
};

async function route(request, env) {
  const url = new URL(request.url);
  const origin = request.headers.get("Origin");
  const allowedOrigins = parseOrigins(env.ALLOWED_ORIGINS);
  const originAllowed = origin !== null && allowedOrigins.has(origin);
  const cors = originAllowed ? { "Access-Control-Allow-Origin": origin } : {};

  if (origin !== null && !originAllowed) {
    return toResponse(result(403, { error: "forbidden_origin", message: "This origin may not use the progress API." }), {});
  }
  if (url.pathname !== "/progress") {
    return toResponse(result(404, { error: "not_found", message: "Unknown endpoint." }), cors);
  }

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        ...BASE_HEADERS,
        ...cors,
        "Access-Control-Allow-Methods": "GET, PUT, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": "600",
      },
    });
  }

  let r;
  if (request.method === "GET") {
    r = await handleGet(env);
  } else if (request.method === "PUT") {
    // Writes require a browser request from an allowed origin.
    r = originAllowed
      ? await handlePut(request, env)
      : result(403, { error: "forbidden_origin", message: "Writes are only accepted from the dashboard origin." });
  } else {
    r = result(405, { error: "method_not_allowed", message: "Use GET or PUT." }, { Allow: "GET, PUT, OPTIONS" });
  }
  return toResponse(r, cors);
}

/* ---------- handlers ---------- */

async function handleGet(env) {
  const loaded = await readProgress(env);
  if (loaded.failure) return loaded.failure;
  return result(200, publicView(loaded.state));
}

async function handlePut(request, env) {
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
    return result(413, { error: "payload_too_large", message: "Request body is too large." });
  }

  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return result(400, { error: "invalid_json", message: "Request body must be valid JSON." });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return result(400, { error: "invalid_payload", message: "Request body must be a JSON object." });
  }
  if (!Array.isArray(body.completedTasks)) {
    return result(400, { error: "invalid_payload", message: "completedTasks must be an array of task IDs." });
  }
  if (typeof body.baseVersion !== "string" || body.baseVersion === "") {
    return result(400, { error: "invalid_payload", message: "baseVersion is required (use the version returned by GET /progress)." });
  }

  const invalidIds = [...new Set(
    body.completedTasks.filter(id => typeof id !== "string" || !VALID_IDS.has(id)).map(id => String(id).slice(0, 64))
  )];
  if (invalidIds.length > 0) {
    return result(400, {
      error: "unknown_task_ids",
      message: "Some task IDs do not exist in the dashboard.",
      invalidIds: invalidIds.slice(0, 20),
    });
  }

  const desired = sanitizeIds(body.completedTasks);
  const current = await readProgress(env);
  if (current.failure) return current.failure;
  if (current.state.version !== body.baseVersion) return conflict(current.state);

  return writeProgress(env, desired, current.state.version);
}

/* ---------- GitHub storage ---------- */

async function readProgress(env) {
  const gh = await github(env, `${contentsRoute(env)}?ref=${encodeURIComponent(env.GITHUB_BRANCH)}`);
  if (gh.networkFailure) return { failure: gh.networkFailure };
  if (!gh.response.ok) return { failure: githubFailure(gh.response) };

  let file;
  try {
    file = await gh.response.json();
  } catch {
    return { failure: result(502, { error: "github_error", message: "GitHub returned an unreadable response." }) };
  }

  // GitHub omits content for files over 1 MB; progress.json should always be small.
  let raw = null;
  if (file.encoding === "base64" && typeof file.content === "string") {
    try {
      raw = decodeUtf8(file.content);
    } catch {
      raw = null;
    }
  }
  if (raw === null) {
    return { failure: result(502, { error: "progress_file_unreadable", message: "progress.json could not be decoded." }) };
  }

  const parsed = parseProgress(raw);
  if (!parsed) {
    return { failure: result(502, { error: "progress_file_malformed", message: "progress.json does not contain valid progress data. Fix the file in the repository." }) };
  }

  return {
    state: {
      completedTasks: sanitizeIds(parsed.completedTasks),
      updatedAt: parsed.updatedAt,
      version: file.sha,
    },
  };
}

async function writeProgress(env, completedTasks, expectedVersion) {
  const updatedAt = new Date().toISOString();
  const document = JSON.stringify({ completedTasks, updatedAt }, null, 2) + "\n";

  const gh = await github(env, contentsRoute(env), {
    method: "PUT",
    body: JSON.stringify({
      message: `${COMMIT_MESSAGE} (${completedTasks.length} completed)`,
      content: encodeUtf8Base64(document),
      sha: expectedVersion,
      branch: env.GITHUB_BRANCH,
    }),
  });
  if (gh.networkFailure) return gh.networkFailure;

  // 409/422 from GitHub means the file moved between our read and our write.
  // Re-read it and let the client merge its change onto the latest state.
  if (gh.response.status === 409 || gh.response.status === 422) {
    const latest = await readProgress(env);
    if (latest.failure) return latest.failure;
    if (latest.state.version === expectedVersion) {
      return result(502, { error: "github_error", message: "GitHub rejected the update." });
    }
    return conflict(latest.state);
  }
  if (!gh.response.ok) return githubFailure(gh.response);

  const saved = await gh.response.json().catch(() => null);
  return result(200, {
    completedTasks,
    updatedAt,
    version: saved && saved.content && saved.content.sha ? saved.content.sha : null,
  });
}

async function github(env, route, init = {}) {
  const url = `https://api.github.com/repos/${encodeURIComponent(env.GITHUB_OWNER)}/${encodeURIComponent(env.GITHUB_REPO)}${route}`;
  try {
    const response = await fetch(url, {
      method: init.method || "GET",
      body: init.body,
      headers: {
        "Accept": "application/vnd.github+json",
        "Authorization": `Bearer ${env.GITHUB_TOKEN}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "frontend-tasks-progress-worker",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
    });
    return { response };
  } catch {
    return {
      networkFailure: result(502, { error: "github_unreachable", message: "Could not reach GitHub. Try again shortly." }),
    };
  }
}

function contentsRoute(env) {
  return `/contents/${env.GITHUB_PATH.split("/").map(encodeURIComponent).join("/")}`;
}

function githubFailure(response) {
  const limited = response.status === 429 || (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0");
  if (limited) {
    return result(
      503,
      { error: "github_rate_limited", message: "GitHub rate limit reached. Try again later." },
      { "Retry-After": response.headers.get("retry-after") || "60" }
    );
  }
  if (response.status === 401) {
    return result(502, { error: "github_auth_failed", message: "GitHub rejected the server token. The repository owner must check the GITHUB_TOKEN secret." });
  }
  if (response.status === 403) {
    return result(502, { error: "github_forbidden", message: "The GITHUB_TOKEN does not have access to this repository." });
  }
  if (response.status === 404) {
    return result(502, { error: "github_not_found", message: "Repository, branch, or progress.json was not found. Check the GITHUB_* variables." });
  }
  return result(502, { error: "github_error", message: "GitHub returned an unexpected error." });
}

/* ---------- data helpers ---------- */

function parseProgress(raw) {
  if (raw.trim() === "") return { completedTasks: [], updatedAt: null };
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || !Array.isArray(data.completedTasks)) return null;
  return {
    completedTasks: data.completedTasks,
    updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : null,
  };
}

/** Keep only known, unique IDs, in dashboard order. Unknown IDs are dropped. */
function sanitizeIds(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  for (const id of list) {
    if (typeof id === "string" && VALID_IDS.has(id)) seen.add(id);
  }
  return [...seen].sort((a, b) => ORDER.get(a) - ORDER.get(b));
}

function publicView(state) {
  return { completedTasks: state.completedTasks, updatedAt: state.updatedAt, version: state.version };
}

function conflict(state) {
  return result(409, {
    error: "conflict",
    message: "progress.json changed since your last load. Reapply your change to the latest state and retry.",
    current: publicView(state),
  });
}

function parseOrigins(value) {
  return new Set(String(value || "").split(",").map(s => s.trim()).filter(Boolean));
}

function encodeUtf8Base64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function decodeUtf8(base64) {
  const binary = atob(base64.replace(/\s/g, ""));
  const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/* ---------- response helpers ---------- */

function result(status, body, headers = {}) {
  return { status, body, headers };
}

function toResponse(r, cors) {
  return new Response(JSON.stringify(r.body), {
    status: r.status,
    headers: { ...BASE_HEADERS, ...cors, ...(r.headers || {}) },
  });
}
