'use strict';
const axios = require('axios');

const BB_API = 'https://api.bitbucket.org/2.0';

/**
 * Create an authenticated Bitbucket API client.
 * Atlassian API tokens use Basic auth with email:token.
 * @param {string} email  Atlassian account email
 * @param {string} token  Bitbucket API token
 */
function createClient(email, token) {
  const instance = axios.create({
    baseURL: BB_API,
    auth: { username: email, password: token },
    timeout: 30_000,
  });

  instance.interceptors.response.use(undefined, (err) => {
    if (err.response?.status === 401) {
      throw new Error(
        'Bitbucket API returned 401 Unauthorized.\n' +
          '  • Check that BB_EMAIL and BB_TOKEN in your .env are correct.\n' +
          '  • BB_EMAIL must be your Atlassian account email.\n' +
          '  • BB_TOKEN must be a valid API token with "Issues: Read" scope.\n' +
          '  • Create tokens at: https://bitbucket.org/account/settings/api-tokens',
      );
    }
    return Promise.reject(err);
  });

  return instance;
}

/**
 * Paginate through a Bitbucket collection endpoint.
 * Follows the `next` links returned by the API.
 */
async function paginate(client, path, params = {}) {
  const results = [];
  let isFirst = true;
  let nextUrl = null;

  while (true) {
    let response;
    if (isFirst) {
      response = await client.get(path, { params });
      isFirst = false;
    } else {
      // `next` is an absolute URL — axios uses it as-is (no baseURL prepended)
      response = await client.get(nextUrl);
    }

    const data = response.data;
    results.push(...(data.values ?? []));

    if (!data.next) break;
    nextUrl = data.next;
  }

  return results;
}

/**
 * Fetch all issues sorted by ID.
 */
async function fetchAllIssues(client, workspace, repo) {
  return paginate(client, `/repositories/${workspace}/${repo}/issues`, {
    sort: 'id',
    pagelen: 50,
  });
}

/**
 * Fetch all comments for an issue.
 */
async function fetchComments(client, workspace, repo, issueId) {
  return paginate(
    client,
    `/repositories/${workspace}/${repo}/issues/${issueId}/comments`,
    { pagelen: 50 },
  );
}

/**
 * Fetch all change-history entries for an issue
 * (state changes, priority changes, assignee changes, etc.)
 */
async function fetchChanges(client, workspace, repo, issueId) {
  return paginate(
    client,
    `/repositories/${workspace}/${repo}/issues/${issueId}/changes`,
    { pagelen: 50 },
  );
}

/**
 * Fetch the list of attachment metadata for an issue.
 */
async function fetchAttachmentsList(client, workspace, repo, issueId) {
  return paginate(
    client,
    `/repositories/${workspace}/${repo}/issues/${issueId}/attachments`,
    { pagelen: 50 },
  );
}

/**
 * Download a single attachment.
 *
 * Bitbucket returns a 302 to a time-limited CDN URL. We follow it
 * in two explicit steps so we don't accidentally send auth headers to the CDN.
 *
 * @returns {{ data: Buffer, contentType: string }}
 */
async function downloadAttachment(client, workspace, repo, issueId, filename) {
  const apiPath = `/repositories/${workspace}/${repo}/issues/${issueId}/attachments/${encodeURIComponent(filename)}`;

  // Step 1: ask BB API for the file — it may respond 302 or 200 directly.
  let cdnUrl = null;
  try {
    const headResponse = await client.get(apiPath, {
      maxRedirects: 0,
      validateStatus: (s) => s >= 200 && s < 400,
    });

    if (headResponse.status === 200) {
      // Got the data directly
      return {
        data: Buffer.from(headResponse.data),
        contentType:
          headResponse.headers['content-type'] ?? 'application/octet-stream',
      };
    }

    // 302 with redirect location
    cdnUrl = headResponse.headers?.location;
  } catch (err) {
    if (err.response?.status === 302) {
      cdnUrl = err.response.headers?.location;
    } else {
      throw err;
    }
  }

  if (!cdnUrl) {
    throw new Error(
      `No redirect URL for attachment "${filename}" on issue #${issueId}`,
    );
  }

  // Step 2: download from CDN without auth headers
  const cdnResponse = await axios.get(cdnUrl, {
    responseType: 'arraybuffer',
    timeout: 60_000,
  });

  return {
    data: Buffer.from(cdnResponse.data),
    contentType:
      cdnResponse.headers['content-type'] ?? 'application/octet-stream',
  };
}

/**
 * Get the current number of open+closed issues/PRs in the repo
 * (used to detect non-empty repos before migration).
 */
async function getRepoIssueCount(client, workspace, repo) {
  const response = await client.get(`/repositories/${workspace}/${repo}`, {
    params: { fields: 'has_issues' },
  });
  // This doesn't give a count; we do a lightweight issue fetch instead
  const issues = await client.get(`/repositories/${workspace}/${repo}/issues`, {
    params: { pagelen: 1 },
  });
  return issues.data.size ?? 0;
}

module.exports = {
  createClient,
  fetchAllIssues,
  fetchComments,
  fetchChanges,
  fetchAttachmentsList,
  downloadAttachment,
  getRepoIssueCount,
};
