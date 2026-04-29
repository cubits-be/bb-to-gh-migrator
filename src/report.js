'use strict';
const path = require('path');
const fse = require('fs-extra');

/**
 * Generate output/attachments-report.md from collected attachment metadata.
 *
 * @param {Array<{
 *   issueId: number,
 *   issueTitle: string,
 *   filename: string,
 *   bbUrl: string,
 *   mimeType: string,
 *   isImage: boolean,
 *   localPath: string|null,
 *   uploadedUrl: string|null,
 *   error: string|null
 * }>} reportData
 * @param {string} outputDir
 */
async function generateReport(reportData, outputDir) {
  const reportPath = path.join(outputDir, 'attachments-report.md');
  await fse.ensureDir(outputDir);

  if (reportData.length === 0) {
    await fse.writeFile(
      reportPath,
      '# Attachments Report\n\nNo attachments were found.\n',
      'utf-8',
    );
    return reportPath;
  }

  const generated = new Date().toISOString().split('T')[0];

  const nonImages = reportData.filter((a) => !a.isImage);
  const images = reportData.filter((a) => a.isImage);

  let md = `# Attachments Report\n\n`;
  md += `*Generated: ${generated} — ${reportData.length} total attachment(s)*\n\n`;

  // ── Non-image files (need manual re-linking) ──────────────────────────────
  if (nonImages.length > 0) {
    md += `## Non-image files — action required\n\n`;
    md += `These files could not be embedded inline. Upload them manually to the corresponding GitHub issue.\n\n`;
    md += `| Issue | Title | Filename | MIME type | BB URL | Local file |\n`;
    md += `|-------|-------|----------|-----------|--------|------------|\n`;

    for (const att of nonImages) {
      const issueLink = `[#${att.issueId}](https://bitbucket.org/-/issues/${att.issueId})`;
      const bbLink = att.bbUrl ? `[download](${att.bbUrl})` : '—';
      const local = att.localPath
        ? `\`${path.relative(outputDir, att.localPath)}\``
        : att.error
          ? `*(error: ${esc(att.error)})*`
          : '—';
      md += `| ${issueLink} | ${esc(att.issueTitle)} | \`${esc(att.filename)}\` | ${att.mimeType ?? '—'} | ${bbLink} | ${local} |\n`;
    }
    md += '\n';
  }

  // ── Images ────────────────────────────────────────────────────────────────
  if (images.length > 0) {
    md += `## Images\n\n`;
    md += `| Issue | Title | Filename | Embedded | Local file | Uploaded URL |\n`;
    md += `|-------|-------|----------|----------|------------|---------------|\n`;

    for (const att of images) {
      const issueLink = `[#${att.issueId}](https://bitbucket.org/-/issues/${att.issueId})`;
      const embedded = att.uploadedUrl ? '✓ inline' : '✗ see local';
      const local = att.localPath
        ? `\`${path.relative(outputDir, att.localPath)}\``
        : att.error
          ? `*(error: ${esc(att.error)})*`
          : '—';
      const uploaded = att.uploadedUrl ? `[link](${att.uploadedUrl})` : '—';
      md += `| ${issueLink} | ${esc(att.issueTitle)} | \`${esc(att.filename)}\` | ${embedded} | ${local} | ${uploaded} |\n`;
    }
    md += '\n';
  }

  await fse.writeFile(reportPath, md, 'utf-8');
  return reportPath;
}

function esc(str) {
  return (str ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

module.exports = { generateReport };
