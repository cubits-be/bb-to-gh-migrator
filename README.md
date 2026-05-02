# bb-to-gh-migrator

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

> Migrate Bitbucket issues to GitHub with maximum fidelity.

### What gets migrated

| Data                               | Notes                                                                                               |
| ---------------------------------- | --------------------------------------------------------------------------------------------------- |
| Issue title, body (Markdown)       | Copied verbatim                                                                                     |
| Original creation & update dates   | Via GitHub Import API                                                                               |
| Reporter attribution               | Embedded in issue body                                                                              |
| State (open / closed)              | Mapped; original BB state kept as label                                                             |
| Kind, priority, component, version | Converted to GitHub labels                                                                          |
| Milestone                          | Created in target repo                                                                              |
| Assignee                           | Mapped via `USER_MAP` if provided                                                                   |
| Comments                           | Including timestamps and author attribution                                                         |
| State-change history               | Embedded in issue body as a collapsible `<details>` block; changes with messages become comments    |
| Attachments (images)               | Downloaded to `output/attachments/`; embedded via GitHub Release assets with `--upload-images`      |
| Attachments (non-image files)      | Downloaded to `output/attachments/`; listed in `output/attachments-report.md` for manual re-linking |
| **Issue numbers**                  | Preserved by creating placeholder issues for any gaps (requires empty target repo)                  |

---

## Setup

```bash
git clone <this-repo>
cd bb-to-gh-migrator
npm install
cp .env.example .env
# Edit .env with your credentials
```

### Prerequisites

- **Empty GitHub repository** — required for issue-number preservation (GitHub issues and PRs share a sequential counter; any existing content shifts numbers).
- **Bitbucket API token** — create one at [Bitbucket account settings](https://bitbucket.org/account/settings/api-tokens) with the **Issues: Read** scope.
- **GitHub Personal Access Token** — two options:
  - **Classic PAT** (recommended) — needs the `repo` scope. Works out of the box with all endpoints including the Import API preview.
  - **Fine-grained PAT** — requires the following repository permissions: **Issues** (read/write), **Pull requests** (read/write), **Administration** (read/write). The `administration=write` scope is required by the GitHub Issues Import API even though it is not documented.

---

## Usage

```bash
node src/index.js [options]
```

| Option                   | Description                                                       |
| ------------------------ | ----------------------------------------------------------------- |
| `--dry-run`              | Log all actions without creating anything on GitHub               |
| `--from-issue <n>`       | Resume from Bitbucket issue ID N (skips already-processed issues) |
| `--skip-placeholders`    | Don't preserve issue numbers (skip placeholder creation)          |
| `--upload-images`        | Upload image attachments to a GitHub Release for inline embedding |
| `--output-dir <dir>`     | Directory for report and downloads (default: `./output`)          |
| `--user-map-file <file>` | Path to a JSON file mapping BB usernames → GH logins              |

### Examples

```bash
# Dry run — see what will happen without touching GitHub
node src/index.js --dry-run

# Real migration
node src/index.js

# Resume after a failure starting from issue #42
node src/index.js --from-issue 42

# Skip number preservation (faster, fewer API calls)
node src/index.js --skip-placeholders

# Upload images inline (uses GitHub Release as file store)
node src/index.js --upload-images
```

---

## Issue number preservation

GitHub does not allow setting arbitrary issue numbers. The workaround is:

1. Start with a **completely empty repository** (zero issues, zero PRs).
2. The tool creates locked "placeholder" issues for any gaps in the Bitbucket sequence.
3. Because GitHub numbers issues sequentially, the real migrated issue gets the correct number.

> **Warning:** If your Bitbucket repo had deleted issues, there will be gaps. Placeholders fill those gaps. The placeholders are labeled `migration-placeholder` and can be deleted after migration — but deleting them won't affect the numbers of subsequent issues.

---

## State mapping

| Bitbucket state | GitHub state | Label added          |
| --------------- | ------------ | -------------------- |
| `new`           | open         | —                    |
| `open`          | open         | —                    |
| `resolved`      | closed       | —                    |
| `closed`        | closed       | —                    |
| `duplicate`     | closed       | `bb-state:duplicate` |
| `wontfix`       | closed       | `bb-state:wontfix`   |
| `invalid`       | closed       | `bb-state:invalid`   |
| `on hold`       | closed       | `bb-state:on-hold`   |

---

## Output

```
output/
├── migration-state.json        # Resume state; tracks which issues were imported
├── attachments-report.md       # All attachments with original BB URLs
└── attachments/
    ├── issue-1/
    │   ├── screenshot.png
    │   └── design.pdf
    └── issue-2/
        └── ...
```

### Resuming after failure

The migration saves progress to `output/migration-state.json` after each issue. If the run fails:

```bash
# The tool will automatically skip already-imported issues
node src/index.js --from-issue <last-failed-id>
```

---

## Non-image attachments report

`output/attachments-report.md` contains a Markdown table of all non-image files (PDFs, ZIPs, Word docs, etc.) with:

- The issue number and title
- The filename
- The original Bitbucket URL (for manual download)
- The local downloaded path

Use this report to manually re-attach files to the corresponding GitHub issues after migration.

---

## Limitations

- **User attribution** — GitHub issues/comments are created under the token owner's account. Original authors are embedded as plain text (e.g. _"Originally reported by john.doe"_). If `USER_MAP` maps a Bitbucket nickname to an existing GitHub login, the assignee field is set correctly.
- **GitHub Import API** — Uses the undocumented `golden-comet` preview API (`application/vnd.github.golden-comet-preview+json`). This is the only GitHub API that supports custom `created_at` timestamps. It is not officially documented and could be removed by GitHub.
- **Throughput** — GitHub's secondary rate limit caps content-generating requests at ~500/hour. With Import API polling overhead, expect ~50–100 issues/hour.
- **Image upload** — `--upload-images` uses GitHub Release assets as a file store (stable, public URLs). Each image is uploaded as `issue-{id}-{filename}` to a `migration-attachments` pre-release tag.

---

## Acknowledgements

This project was largely written by [GitHub Copilot](https://github.com/features/copilot) (Claude Sonnet 4.6), guided by [@cubits-be](https://github.com/cubits-be).
