'use strict';
const axios = require('axios');
const log = require('./logger');

const GH_API = 'https://api.github.com';
const IMPORT_ACCEPT = 'application/vnd.github.golden-comet-preview+json';
const DEFAULT_ACCEPT = 'application/vnd.github+json';

const IMPORT_POLL_INTERVAL_MS = 2_500;
const IMPORT_POLL_TIMEOUT_MS = 5 * 60 * 1_000; // 5 min max per issue

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Create an authenticated GitHub API client.
 * The token is also stored as `._token` for use with the uploads API.
 */
function createClient(token) {
  const instance = axios.create({
    baseURL: GH_API,
    headers: {
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
    timeout: 30_000,
  });
  instance._token = token;

  // Proactively slow down when primary rate limit is running low.
  instance.interceptors.response.use(async (response) => {
    const remaining = parseInt(
      response.headers['x-ratelimit-remaining'] ?? '9999',
      10,
    );
    const reset = parseInt(response.headers['x-ratelimit-reset'] ?? '0', 10);
    if (remaining < 200 && remaining > 0) {
      const waitMs = reset * 1_000 - Date.now() + 1_000;
      if (waitMs > 0) {
        log.warn(
          `Rate limit low (${remaining} remaining). Waiting ${Math.ceil(waitMs / 1000)}s for reset…`,
        );
        await sleep(Math.max(waitMs, 0));
      }
    }
    return response;
  }, (err) => Promise.reject(err));

  return instance;
}

/**
 * Inspect rate-limit headers and wait if needed.
 * Returns true if the caller should retry, false otherwise.
 * Throws immediately for permission errors (403 without rate-limit signals).
 */
async function handleRateLimitError(err) {
  const status = err.response?.status;
  if (status !== 429 && status !== 403) return false;

  const retryAfter = err.response.headers['retry-after'];
  const resetEpoch = err.response.headers['x-ratelimit-remaining'] === '0'
    ? err.response.headers['x-ratelimit-reset']
    : null;

  // A 403 with no rate-limit signals is a permission error, not a ban.
  // Retrying won't help — surface it immediately.
  if (status === 403 && !retryAfter && !resetEpoch) {
    const message = err.response.data?.message ?? 'unknown';
    const required = err.response.headers['x-accepted-github-permissions'] ?? '';
    log.error(
      `GitHub permission denied (HTTP 403): ${message}` +
        (required ? `\n  Required permissions: ${required}` : ''),
    );
    process.exit(1);
  }

  let waitMs;
  if (retryAfter) {
    waitMs = parseInt(retryAfter, 10) * 1_000 + 500;
  } else if (resetEpoch) {
    waitMs = parseInt(resetEpoch, 10) * 1_000 - Date.now() + 1_000;
  } else {
    waitMs = 60_000;
  }

  const waitSecs = Math.ceil(waitMs / 1000);
  const retryAt = new Date(Date.now() + waitMs).toLocaleTimeString();

  // For long bans (>5 min) don't block the terminal — exit and let the user retry.
  if (waitMs > 5 * 60 * 1_000) {
    log.error(
      `GitHub secondary rate limit hit. Retry after ${waitSecs}s (at ${retryAt}).\n` +
        `  Run again at or after ${retryAt} — progress is saved and will resume automatically.`,
    );
    process.exit(2);
  }

  log.warn(`Rate limited. Waiting ${waitSecs}s (until ${retryAt})…`);
  await sleep(Math.max(waitMs, 0));
  return true;
}

async function withRetry(fn, maxRetries = 4) {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const isLast = attempt === maxRetries - 1;
      if (!isLast && (await handleRateLimitError(err))) continue;
      throw err;
    }
  }
}

// ─── Labels ─────────────────────────────────────────────────────────────────

/**
 * Fetch all existing label names in the repo (single paginated call).
 */
async function fetchExistingLabels(client, owner, repo) {
  const existing = new Set();
  let page = 1;
  while (true) {
    const response = await client.get(`/repos/${owner}/${repo}/labels`, {
      params: { per_page: 100, page },
      headers: { Accept: DEFAULT_ACCEPT },
    });
    for (const label of response.data) existing.add(label.name);
    if (response.data.length < 100) break;
    page++;
  }
  return existing;
}

/**
 * Create a single label. Skips silently if it already exists (caller pre-checks).
 */
async function createLabel(client, owner, repo, name, color, description = '') {
  return withRetry(async () => {
    try {
      await client.post(
        `/repos/${owner}/${repo}/labels`,
        { name, color, description },
        { headers: { Accept: DEFAULT_ACCEPT } },
      );
    } catch (err) {
      if (err.response?.status === 422) {
        // Already exists — ignore
      } else {
        throw err;
      }
    }
  });
}

// kept for external callers
async function ensureLabel(client, owner, repo, name, color, description = '') {
  return createLabel(client, owner, repo, name, color, description);
}

// ─── Milestones ──────────────────────────────────────────────────────────────

async function getExistingMilestones(client, owner, repo) {
  const response = await client.get(`/repos/${owner}/${repo}/milestones`, {
    params: { per_page: 100, state: 'all' },
    headers: { Accept: DEFAULT_ACCEPT },
  });
  return response.data;
}

async function ensureMilestone(client, owner, repo, title) {
  return withRetry(async () => {
    try {
      const response = await client.post(
        `/repos/${owner}/${repo}/milestones`,
        { title },
        { headers: { Accept: DEFAULT_ACCEPT } },
      );
      return response.data.number;
    } catch (err) {
      if (err.response?.status === 422) {
        // Already exists — find it
        const existing = await getExistingMilestones(client, owner, repo);
        const found = existing.find((m) => m.title === title);
        return found?.number ?? null;
      }
      throw err;
    }
  });
}

// ─── Issue Import API ────────────────────────────────────────────────────────

/**
 * Import a single issue (with all its comments) using the GitHub Import API.
 * Polls until the import completes or fails.
 *
 * @returns {{ issueUrl: string, githubNumber: number }}
 */
async function importIssue(client, owner, repo, payload) {
  return withRetry(async () => {
    const createResponse = await client.post(
      `/repos/${owner}/${repo}/import/issues`,
      payload,
      { headers: { Accept: IMPORT_ACCEPT } },
    );

    const statusUrl = createResponse.data.url;
    const deadline = Date.now() + IMPORT_POLL_TIMEOUT_MS;

    while (Date.now() < deadline) {
      await sleep(IMPORT_POLL_INTERVAL_MS);

      const statusResponse = await client.get(statusUrl, {
        headers: { Accept: IMPORT_ACCEPT },
      });

      const { status } = statusResponse.data;

      if (status === 'imported') {
        const issueUrl = statusResponse.data.issue_url;
        // Extract issue number from URL: .../issues/42
        const match = issueUrl?.match(/\/issues\/(\d+)$/);
        const githubNumber = match ? parseInt(match[1], 10) : null;
        return { issueUrl, githubNumber };
      }

      if (status === 'failed') {
        const errors = statusResponse.data.errors ?? statusResponse.data;
        throw new Error(`GitHub import failed: ${JSON.stringify(errors)}`);
      }

      // status is 'pending' or 'importing' — keep polling
    }

    throw new Error(
      `Import timed out after ${IMPORT_POLL_TIMEOUT_MS / 1000}s for issue payload: "${payload.issue?.title}"`,
    );
  });
}

// ─── Placeholder issues ──────────────────────────────────────────────────────

/**
 * Create, close, and lock a placeholder issue to consume a sequential number.
 * @returns {number} The assigned GitHub issue number
 */
async function createPlaceholder(client, owner, repo) {
  return withRetry(async () => {
    const createResponse = await client.post(
      `/repos/${owner}/${repo}/issues`,
      {
        title: '[Migration placeholder — do not use]',
        body: '_This issue was automatically created as a placeholder during Bitbucket → GitHub issue migration to preserve sequential issue numbers. It can be safely deleted._',
        labels: ['migration-placeholder'],
      },
      { headers: { Accept: DEFAULT_ACCEPT } },
    );

    const number = createResponse.data.number;

    // Close it
    await client.patch(
      `/repos/${owner}/${repo}/issues/${number}`,
      { state: 'closed' },
      { headers: { Accept: DEFAULT_ACCEPT } },
    );

    // Lock it
    try {
      await client.put(
        `/repos/${owner}/${repo}/issues/${number}/lock`,
        { lock_reason: 'resolved' },
        { headers: { Accept: DEFAULT_ACCEPT } },
      );
    } catch {
      // Locking may fail if repo doesn't allow it — non-fatal
    }

    return number;
  });
}

// ─── Repo info ───────────────────────────────────────────────────────────────

/**
 * Return current rate-limit status for display/warning.
 */
async function getRateLimitStatus(client) {
  try {
    const response = await client.get('/rate_limit', {
      headers: { Accept: DEFAULT_ACCEPT },
    });
    return response.data.resources?.core ?? null;
  } catch {
    return null;
  }
}

/**
 * Return the number of open+closed issues in the GitHub repo (approx, via search).
 */
async function getRepoIssueAndPRCount(client, owner, repo) {
  const response = await client.get(`/repos/${owner}/${repo}`, {
    headers: { Accept: DEFAULT_ACCEPT },
  });
  return response.data.open_issues_count ?? 0;
}

// ─── Release assets (for --upload-images) ───────────────────────────────────

/**
 * Find or create a pre-release tagged `migration-attachments` for hosting images.
 */
async function ensureMigrationRelease(client, owner, repo) {
  const tag = 'migration-attachments';

  // Try existing
  try {
    const response = await client.get(
      `/repos/${owner}/${repo}/releases/tags/${tag}`,
      { headers: { Accept: DEFAULT_ACCEPT } },
    );
    return response.data;
  } catch (err) {
    if (err.response?.status !== 404) throw err;
  }

  // Create new pre-release
  const response = await client.post(
    `/repos/${owner}/${repo}/releases`,
    {
      tag_name: tag,
      name: 'Migration Attachments',
      body: 'Image attachments migrated from Bitbucket issues. Do not delete this release.',
      draft: false,
      prerelease: true,
    },
    { headers: { Accept: DEFAULT_ACCEPT } },
  );
  return response.data;
}

/**
 * Upload a file as a release asset and return its browser_download_url.
 */
async function uploadReleaseAsset(
  client,
  owner,
  repo,
  releaseId,
  name,
  data,
  contentType,
) {
  const uploadUrl = `https://uploads.github.com/repos/${owner}/${repo}/releases/${releaseId}/assets`;

  const response = await axios.post(uploadUrl, data, {
    params: { name },
    headers: {
      Authorization: `Bearer ${client._token}`,
      'Content-Type': contentType ?? 'application/octet-stream',
      Accept: DEFAULT_ACCEPT,
      'X-GitHub-Api-Version': '2022-11-28',
    },
    maxContentLength: Infinity,
    maxBodyLength: Infinity,
    timeout: 120_000,
  });

  return response.data.browser_download_url;
}

module.exports = {
  createClient,
  fetchExistingLabels,
  ensureLabel,
  ensureMilestone,
  importIssue,
  createPlaceholder,
  ensureMigrationRelease,
  uploadReleaseAsset,
  getRepoIssueAndPRCount,
  getRateLimitStatus,
  sleep,
};
