'use strict';
const path = require('path');
const fse = require('fs-extra');

const BB = require('./bitbucket');
const GH = require('./github');
const { isImage, getMimeType } = require('./attachments');
const { generateReport } = require('./report');
const log = require('./logger');

// ─── State persistence ───────────────────────────────────────────────────────

async function loadState(statePath) {
  try {
    return await fse.readJson(statePath);
  } catch {
    return { githubCounter: 0, importedIssues: {}, milestonesMap: {} };
  }
}

async function saveState(statePath, state) {
  await fse.outputJson(statePath, state, { spaces: 2 });
}

// ─── Label definitions ───────────────────────────────────────────────────────

const KIND_COLORS = {
  bug: 'd73a4a',
  enhancement: 'a2eeef',
  proposal: '0075ca',
  task: 'e4e669',
};

const PRIORITY_COLORS = {
  trivial: 'e4f0f6',
  minor: 'cce5ff',
  major: 'f9d71c',
  critical: 'e99695',
  blocker: 'b60205',
};

const STATE_COLOR = 'cccccc';
const COMPONENT_COLOR = 'bfd4f2';
const VERSION_COLOR = 'fef2c0';
const PLACEHOLDER_COLOR = 'eeeeee';

// States that should be mapped to GitHub "closed"
const CLOSED_STATES = new Set([
  'resolved',
  'closed',
  'duplicate',
  'wontfix',
  'invalid',
  'on hold',
]);

// States for which we add an extra label (resolved/closed are obvious from GH state)
const EXTRA_LABEL_STATES = new Set([
  'duplicate',
  'wontfix',
  'invalid',
  'on hold',
]);

// ─── Setup: labels & milestones ──────────────────────────────────────────────

async function setupLabelsAndMilestones(
  ghClient,
  owner,
  repo,
  issues,
  dryRun,
  state,
) {
  log.info('Setting up GitHub labels…');

  // Collect all values we need labels for
  const kinds = new Set();
  const priorities = new Set();
  const extraStates = new Set();
  const components = new Set();
  const versions = new Set();

  for (const issue of issues) {
    if (issue.kind) kinds.add(issue.kind);
    if (issue.priority) priorities.add(issue.priority);
    if (issue.state && EXTRA_LABEL_STATES.has(issue.state))
      extraStates.add(issue.state);
    if (issue.component?.name) components.add(issue.component.name);
    if (issue.version?.name) versions.add(issue.version.name);
  }

  const labelsToCreate = [
    // placeholder label always created
    {
      name: 'migration-placeholder',
      color: PLACEHOLDER_COLOR,
      description: 'Placeholder for issue number preservation',
    },
    // kind labels
    ...[...kinds].map((k) => ({
      name: k,
      color: KIND_COLORS[k] ?? 'ededed',
      description: `Bitbucket kind: ${k}`,
    })),
    // priority labels
    ...[...priorities].map((p) => ({
      name: `priority:${p}`,
      color: PRIORITY_COLORS[p] ?? 'ededed',
      description: `Bitbucket priority: ${p}`,
    })),
    // BB state labels (duplicate, wontfix, invalid, on-hold)
    ...[...extraStates].map((s) => ({
      name: `bb-state:${s.replace(' ', '-')}`,
      color: STATE_COLOR,
      description: `Original Bitbucket state: ${s}`,
    })),
    // component labels
    ...[...components].map((c) => ({
      name: `component:${c}`,
      color: COMPONENT_COLOR,
      description: `Bitbucket component: ${c}`,
    })),
    // version labels
    ...[...versions].map((v) => ({
      name: `version:${v}`,
      color: VERSION_COLOR,
      description: `Bitbucket version: ${v}`,
    })),
  ];

  let existingLabels = new Set();
  if (!dryRun) {
    log.info('Fetching existing GitHub labels…');
    existingLabels = await GH.fetchExistingLabels(ghClient, owner, repo);
    log.info(`  Found ${existingLabels.size} existing label(s)`);
  }

  for (const label of labelsToCreate) {
    if (dryRun) {
      log.dryRun(`Would create label: "${label.name}" (#${label.color})`);
    } else if (existingLabels.has(label.name)) {
      log.skip(`  Label already exists: "${label.name}"`);
    } else {
      await GH.ensureLabel(
        ghClient,
        owner,
        repo,
        label.name,
        label.color,
        label.description,
      );
      log.success(`  Created label: "${label.name}"`);
      await GH.sleep(2_000);
    }
  }

  // Milestones
  log.info('Setting up GitHub milestones…');
  const milestones = new Set(
    issues.map((i) => i.milestone?.name).filter(Boolean),
  );
  const milestonesMap = { ...(state.milestonesMap ?? {}) };

  for (const title of milestones) {
    if (milestonesMap[title]) continue;
    if (dryRun) {
      log.dryRun(`Would create milestone: "${title}"`);
      milestonesMap[title] = 0;
    } else {
      const number = await GH.ensureMilestone(ghClient, owner, repo, title);
      milestonesMap[title] = number;
      await GH.sleep(1_000);
    }
  }

  return milestonesMap;
}

// ─── Build issue body ────────────────────────────────────────────────────────

function formatDate(isoString) {
  if (!isoString) return '—';
  return isoString.split('T')[0];
}

function userLink(user) {
  if (!user) return 'unknown';
  const name = user.display_name ?? user.nickname ?? 'unknown';
  return user.nickname
    ? `[${name}](https://bitbucket.org/${user.nickname})`
    : name;
}

function buildIssueBody(
  issue,
  changes,
  processedAttachments,
  bbWorkspace,
  bbRepo,
) {
  const bbIssueUrl = `https://bitbucket.org/${bbWorkspace}/${bbRepo}/issues/${issue.id}`;
  const reporter = userLink(issue.reporter);

  let body = issue.content?.raw?.trim() ?? '';

  // ── Attribution ──────────────────────────────────────────────────────────
  body += `\n\n---\n\n`;
  body += `> **Originally reported by** ${reporter} on [Bitbucket #${issue.id}](${bbIssueUrl})`;
  if (issue.created_on) body += ` · ${formatDate(issue.created_on)}`;
  body += `\n`;

  // ── Metadata table ────────────────────────────────────────────────────────
  const metaRows = [];
  if (issue.kind) metaRows.push(['Kind', issue.kind]);
  if (issue.priority) metaRows.push(['Priority', issue.priority]);
  if (issue.state) metaRows.push(['State', issue.state]);
  if (issue.component?.name) metaRows.push(['Component', issue.component.name]);
  if (issue.version?.name) metaRows.push(['Version', issue.version.name]);
  if (issue.milestone?.name) metaRows.push(['Milestone', issue.milestone.name]);
  if (issue.assignee?.display_name)
    metaRows.push(['Assignee', issue.assignee.display_name]);
  if (issue.votes > 0) metaRows.push(['Votes', String(issue.votes)]);

  if (metaRows.length > 0) {
    body += `\n<details>\n<summary>📋 Original Bitbucket metadata</summary>\n\n`;
    body += `| Field | Value |\n|-------|-------|\n`;
    for (const [field, value] of metaRows) {
      body += `| ${field} | ${value} |\n`;
    }
    body += `\n</details>\n`;
  }

  // ── Change history ────────────────────────────────────────────────────────
  const historyRows = [];
  for (const change of changes) {
    const actor = change.user ?? change.actor;
    const author = actor?.display_name ?? actor?.nickname ?? 'unknown';
    const date = formatDate(change.created_on);
    for (const [field, vals] of Object.entries(change.changes ?? {})) {
      // Skip content/attachment diffs — too verbose
      if (field === 'content' || field === 'attachments') continue;
      const label = field
        .replace('_account_id', '')
        .replace(/_/g, ' ')
        .replace(/\b\w/g, (c) => c.toUpperCase());
      const from = vals.old != null ? `\`${vals.old}\`` : '—';
      const to = vals.new != null ? `\`${vals.new}\`` : '—';
      historyRows.push(`| ${date} | ${author} | ${label} | ${from} | ${to} |`);
    }
  }

  if (historyRows.length > 0) {
    body += `\n<details>\n<summary>🔄 Change history (${historyRows.length} event${historyRows.length !== 1 ? 's' : ''})</summary>\n\n`;
    body += `| Date | Author | Field | From | To |\n|------|--------|-------|------|----|>\n`;
    body += historyRows.join('\n');
    body += `\n\n</details>\n`;
  }

  // ── Attachments ───────────────────────────────────────────────────────────
  if (processedAttachments.length > 0) {
    body += `\n---\n\n### 📎 Attachments\n\n`;
    for (const att of processedAttachments) {
      if (att.isImage && att.uploadedUrl) {
        body += `![${att.filename}](${att.uploadedUrl})\n`;
      } else if (att.isImage) {
        body += `- 🖼️ \`${att.filename}\` *(image — see attachments report)*\n`;
      } else {
        body += `- 📄 \`${att.filename}\` *(see attachments report for download link)*\n`;
      }
    }
  }

  return body;
}

// ─── Build comments ──────────────────────────────────────────────────────────

function buildComments(comments, changes) {
  const items = [];

  // Regular issue comments
  for (const comment of comments) {
    const content = comment.content?.raw?.trim();
    if (!content) continue;

    const author = userLink(comment.user);
    const footer = `\n\n---\n*Originally posted by ${author} on Bitbucket · ${formatDate(comment.created_on)}*`;

    items.push({
      body: content + footer,
      created_at: comment.created_on,
      _ts: new Date(comment.created_on).getTime(),
    });
  }

  // Change events that carry a message
  for (const change of changes) {
    const message = change.message?.raw?.trim();
    if (!message) continue;

    const actor = change.user ?? change.actor;
    const author = userLink(actor);

    // Brief summary of what changed
    const changeParts = [];
    for (const [field, vals] of Object.entries(change.changes ?? {})) {
      if (field === 'content' || field === 'attachments') continue;
      const label = field.replace('_account_id', '').replace(/_/g, ' ');
      changeParts.push(
        `**${label}**: \`${vals.old ?? '—'}\` → \`${vals.new ?? '—'}\``,
      );
    }

    let body = message;
    if (changeParts.length > 0) {
      body += `\n\n*Change: ${changeParts.join(', ')}*`;
    }
    body += `\n\n---\n*Originally by ${author} on Bitbucket · ${formatDate(change.created_on)}*`;

    items.push({
      body,
      created_at: change.created_on,
      _ts: new Date(change.created_on).getTime(),
    });
  }

  // Sort chronologically and strip internal fields
  return items
    .sort((a, b) => a._ts - b._ts)
    .map(({ body, created_at }) => ({ body, created_at }));
}

// ─── Build import payload ────────────────────────────────────────────────────

function buildImportPayload(
  issue,
  comments,
  changes,
  processedAttachments,
  milestonesMap,
  userMap,
  bbWorkspace,
  bbRepo,
) {
  const labels = [];

  if (issue.kind) labels.push(issue.kind);
  if (issue.priority) labels.push(`priority:${issue.priority}`);
  if (issue.state && EXTRA_LABEL_STATES.has(issue.state)) {
    labels.push(`bb-state:${issue.state.replace(' ', '-')}`);
  }
  if (issue.component?.name) labels.push(`component:${issue.component.name}`);
  if (issue.version?.name) labels.push(`version:${issue.version.name}`);

  const isClosed = CLOSED_STATES.has(issue.state);
  const body = buildIssueBody(
    issue,
    changes,
    processedAttachments,
    bbWorkspace,
    bbRepo,
  );
  const milestone = issue.milestone?.name
    ? milestonesMap[issue.milestone.name]
    : undefined;

  const bbAssigneeNick = issue.assignee?.nickname;
  const ghAssignee = bbAssigneeNick ? userMap[bbAssigneeNick] : undefined;

  const importComments = buildComments(comments, changes);

  const issuePayload = {
    title: issue.title,
    body,
    created_at: issue.created_on,
    updated_at: issue.updated_on,
    closed: isClosed,
    labels,
  };

  if (isClosed && issue.updated_on) {
    issuePayload.closed_at = issue.updated_on;
  }
  if (milestone) issuePayload.milestone = milestone;
  if (ghAssignee) issuePayload.assignee = ghAssignee;

  return { issue: issuePayload, comments: importComments };
}

// ─── Attachment processing ───────────────────────────────────────────────────

async function processAttachment(
  bbClient,
  workspace,
  repo,
  issue,
  attachment,
  outputDir,
  uploadConfig,
  dryRun,
) {
  const filename = attachment.name;
  const bbUrl =
    attachment.links?.self?.href ??
    `https://bitbucket.org/${workspace}/${repo}/issues/${issue.id}/attachments/${encodeURIComponent(filename)}`;

  // Quick image check from filename (will be refined after download)
  let imageGuess = isImage(filename, null);

  if (dryRun) {
    return {
      filename,
      isImage: imageGuess,
      localPath: null,
      uploadedUrl: null,
      bbUrl,
      mimeType: null,
    };
  }

  let data, contentType;
  try {
    ({ data, contentType } = await BB.downloadAttachment(
      bbClient,
      workspace,
      repo,
      issue.id,
      filename,
    ));
  } catch (err) {
    log.warn(
      `  Cannot download "${filename}" for issue #${issue.id}: ${err.message}`,
    );
    return {
      filename,
      isImage: imageGuess,
      localPath: null,
      uploadedUrl: null,
      bbUrl,
      mimeType: null,
      error: err.message,
    };
  }

  // Refine the image check with the actual content-type
  const realIsImage = isImage(filename, contentType);
  const mimeType = getMimeType(filename, contentType);

  // Save locally
  const dir = path.join(outputDir, 'attachments', `issue-${issue.id}`);
  await fse.ensureDir(dir);
  const localPath = path.join(dir, filename);
  await fse.writeFile(localPath, data);

  // Optionally upload image to GitHub Release
  let uploadedUrl = null;
  if (uploadConfig && realIsImage) {
    try {
      const assetName = `issue-${issue.id}-${filename}`;
      uploadedUrl = await GH.uploadReleaseAsset(
        uploadConfig.ghClient,
        uploadConfig.owner,
        uploadConfig.repo,
        uploadConfig.release.id,
        assetName,
        data,
        mimeType,
      );
    } catch (err) {
      log.warn(
        `  Could not upload "${filename}" to GitHub Release: ${err.message}`,
      );
    }
  }

  return {
    filename,
    isImage: realIsImage,
    localPath,
    uploadedUrl,
    bbUrl,
    mimeType,
  };
}

// ─── Main migrate function ───────────────────────────────────────────────────

async function migrate(config, options) {
  const {
    dryRun,
    fromIssue,
    skipPlaceholders,
    uploadImages,
    outputDir,
    userMap,
  } = options;
  const { owner, repo } = config.github;
  const { workspace, repo: bbRepo } = config.bitbucket;

  await fse.ensureDir(outputDir);
  const statePath = path.join(outputDir, 'migration-state.json');
  const state = await loadState(statePath);

  log.info(`Bitbucket: ${workspace}/${bbRepo}`);
  log.info(`GitHub:    ${owner}/${repo}`);
  if (dryRun) log.warn('DRY RUN — no changes will be made on GitHub');

  // ── Create API clients ────────────────────────────────────────────────────
  const bbClient = BB.createClient(
    config.bitbucket.email,
    config.bitbucket.token,
  );
  const ghClient = GH.createClient(config.github.token);

  // ── Rate-limit preflight ──────────────────────────────────────────────────
  if (!dryRun) {
    const rl = await GH.getRateLimitStatus(ghClient);
    if (rl) {
      const resetAt = new Date(rl.reset * 1000).toLocaleTimeString();
      if (rl.remaining < 100) {
        log.error(
          `GitHub rate limit critically low: ${rl.remaining}/${rl.limit} remaining (resets at ${resetAt}).\n` +
            'Wait for the limit to reset before running the migration.',
        );
        process.exit(1);
      }
      log.info(
        `GitHub rate limit: ${rl.remaining}/${rl.limit} remaining (resets at ${resetAt})`,
      );
    }
  }

  // ── Safety check: target repo should be empty for number preservation ────
  if (!skipPlaceholders && !state.githubCounter && !dryRun) {
    const existingCount = await GH.getRepoIssueAndPRCount(
      ghClient,
      owner,
      repo,
    );
    if (existingCount > 0) {
      log.error(
        `GitHub repo ${owner}/${repo} already has ${existingCount} open issue(s)/PR(s).` +
          '\nIssue numbers cannot be reliably preserved.' +
          '\nOptions:' +
          '\n  • Use an empty repository' +
          '\n  • Pass --skip-placeholders to skip number preservation',
      );
      process.exit(1);
    }
  }

  // ── Fetch all Bitbucket issues ────────────────────────────────────────────
  log.info('Fetching all Bitbucket issues…');
  let issues = await BB.fetchAllIssues(bbClient, workspace, bbRepo);
  issues.sort((a, b) => a.id - b.id);
  log.success(`Found ${issues.length} issue(s)`);

  // Filter for resume
  if (fromIssue) {
    issues = issues.filter((i) => i.id >= fromIssue);
    log.info(`Resuming from issue #${fromIssue} (${issues.length} remaining)`);
  }

  // ── Labels & milestones ───────────────────────────────────────────────────
  const milestonesMap = await setupLabelsAndMilestones(
    ghClient,
    owner,
    repo,
    issues,
    dryRun,
    state,
  );
  state.milestonesMap = milestonesMap;
  if (!dryRun) await saveState(statePath, state);

  // ── GitHub Release for image uploads ─────────────────────────────────────
  let migrationRelease = null;
  if (uploadImages && !dryRun) {
    log.info('Preparing GitHub Release for image uploads…');
    migrationRelease = await GH.ensureMigrationRelease(ghClient, owner, repo);
    log.success(
      `Using release: "${migrationRelease.tag_name}" (id ${migrationRelease.id})`,
    );
  }

  // ── Main migration loop ───────────────────────────────────────────────────
  let ghCounter = state.githubCounter ?? 0;
  const reportData = [];
  const total = issues.length;

  for (let idx = 0; idx < issues.length; idx++) {
    const issue = issues[idx];

    // Skip already imported
    if (state.importedIssues?.[issue.id]) {
      log.skip(
        `[${idx + 1}/${total}] BB #${issue.id} already imported as GH #${state.importedIssues[issue.id].githubNumber}`,
      );
      ghCounter = Math.max(
        ghCounter,
        state.importedIssues[issue.id].githubNumber,
      );
      continue;
    }

    log.step(idx + 1, total, `BB #${issue.id}: ${issue.title}`);

    // ── Placeholders for gaps ─────────────────────────────────────────────
    if (!skipPlaceholders && !dryRun) {
      while (ghCounter < issue.id - 1) {
        const targetNum = ghCounter + 1;
        log.info(`  ↳ Creating placeholder for gap → GH #${targetNum}`);
        const num = await GH.createPlaceholder(ghClient, owner, repo);
        ghCounter = num;
        await GH.sleep(300);
      }
    } else if (!skipPlaceholders && dryRun) {
      while (ghCounter < issue.id - 1) {
        ghCounter++;
        log.dryRun(`  ↳ Would create placeholder → GH #${ghCounter}`);
      }
    }

    // ── Fetch issue details ───────────────────────────────────────────────
    const [comments, changes, attachmentsList] = await Promise.all([
      BB.fetchComments(bbClient, workspace, bbRepo, issue.id),
      BB.fetchChanges(bbClient, workspace, bbRepo, issue.id),
      BB.fetchAttachmentsList(bbClient, workspace, bbRepo, issue.id),
    ]);

    // ── Process attachments ───────────────────────────────────────────────
    const processedAttachments = [];
    const uploadConfig = migrationRelease
      ? { ghClient, owner, repo, release: migrationRelease }
      : null;

    for (const attachment of attachmentsList) {
      const info = await processAttachment(
        bbClient,
        workspace,
        bbRepo,
        issue,
        attachment,
        outputDir,
        uploadConfig,
        dryRun,
      );
      processedAttachments.push(info);
      reportData.push({
        issueId: issue.id,
        issueTitle: issue.title,
        filename: info.filename,
        bbUrl: info.bbUrl,
        mimeType: info.mimeType,
        isImage: info.isImage,
        localPath: info.localPath,
        uploadedUrl: info.uploadedUrl,
        error: info.error ?? null,
      });
    }

    // ── Build import payload ──────────────────────────────────────────────
    const payload = buildImportPayload(
      issue,
      comments,
      changes,
      processedAttachments,
      milestonesMap,
      userMap ?? {},
      workspace,
      bbRepo,
    );

    if (dryRun) {
      ghCounter++;
      const nextNum = skipPlaceholders ? '?' : String(ghCounter);
      log.dryRun(
        `  Would import → GH #${nextNum}: "${issue.title}"` +
          ` (${comments.length} comment(s), ${attachmentsList.length} attachment(s))`,
      );
      continue;
    }

    // ── Import via GitHub Import API ──────────────────────────────────────
    try {
      const result = await GH.importIssue(ghClient, owner, repo, payload);
      const assignedNumber = result.githubNumber ?? ghCounter + 1;
      ghCounter = assignedNumber;

      log.success(`  ✓ GH #${assignedNumber}: ${result.issueUrl}`);

      state.importedIssues = state.importedIssues ?? {};
      state.importedIssues[issue.id] = {
        githubNumber: assignedNumber,
        url: result.issueUrl,
      };
      state.githubCounter = ghCounter;
      state.lastProcessedBBIssueId = issue.id;
      await saveState(statePath, state);
    } catch (err) {
      log.error(`  ✗ Import failed for BB #${issue.id}: ${err.message}`);
      await saveState(statePath, state);
      throw err;
    }

    // Brief pause between issues to stay within secondary rate limits
    await GH.sleep(500);
  }

  // ── Generate attachments report ───────────────────────────────────────────
  const reportPath = await generateReport(reportData, outputDir);
  log.success(`\nMigration complete!`);
  log.info(`  GitHub counter: ${ghCounter}`);
  log.info(`  State saved:    ${statePath}`);
  log.info(`  Report:         ${reportPath}`);
  log.info(`  Downloads:      ${path.join(outputDir, 'attachments')}`);
}

module.exports = { migrate };
