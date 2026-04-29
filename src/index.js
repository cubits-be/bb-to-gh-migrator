#!/usr/bin/env node
'use strict';

require('dotenv').config();
const { Command } = require('commander');
const fse = require('fs-extra');
const chalk = require('chalk');
const { migrate } = require('./migrator');

const program = new Command();

program
  .name('bb-to-gh')
  .description('Migrate Bitbucket issues to GitHub with full fidelity')
  .version('1.0.0')
  .option('--dry-run', 'Log all actions without creating anything on GitHub')
  .option(
    '--from-issue <n>',
    'Start from Bitbucket issue ID N — skips issues with lower IDs',
    (v) => parseInt(v, 10),
  )
  .option(
    '--skip-placeholders',
    "Don't create placeholder issues to preserve Bitbucket issue numbers",
  )
  .option(
    '--upload-images',
    'Upload image attachments to a GitHub Release for inline embedding (uses github.com/releases as file store)',
  )
  .option(
    '--output-dir <dir>',
    'Directory for the attachments report and downloaded files',
    './output',
  )
  .option(
    '--user-map-file <file>',
    'Path to a JSON file mapping Bitbucket usernames → GitHub logins, e.g. {"bb-alice":"gh-alice"}',
  )
  .action(async (options) => {
    const config = {
      bitbucket: {
        workspace: process.env.BB_WORKSPACE,
        repo: process.env.BB_REPO,
        email: process.env.BB_EMAIL,
        token: process.env.BB_TOKEN,
      },
      github: {
        token: process.env.GH_TOKEN,
        owner: process.env.GH_OWNER,
        repo: process.env.GH_REPO,
      },
    };

    // Validate required env vars
    const missing = [];
    if (!config.bitbucket.workspace) missing.push('BB_WORKSPACE');
    if (!config.bitbucket.repo) missing.push('BB_REPO');
    if (!config.bitbucket.email) missing.push('BB_EMAIL');
    if (!config.bitbucket.token) missing.push('BB_TOKEN');
    if (!config.github.token) missing.push('GH_TOKEN');
    if (!config.github.owner) missing.push('GH_OWNER');
    if (!config.github.repo) missing.push('GH_REPO');

    if (missing.length > 0) {
      console.error(
        chalk.red(
          `\nMissing required environment variables: ${missing.join(', ')}`,
        ),
      );
      console.error(
        chalk.yellow('Copy .env.example to .env and fill in the values.\n'),
      );
      process.exit(1);
    }

    // Load user map
    let userMap = {};
    if (process.env.USER_MAP) {
      try {
        userMap = JSON.parse(process.env.USER_MAP);
      } catch {
        console.warn(
          chalk.yellow(
            'Warning: Could not parse USER_MAP env variable. Ignoring.',
          ),
        );
      }
    }
    if (options.userMapFile) {
      try {
        const extra = JSON.parse(
          await fse.readFile(options.userMapFile, 'utf-8'),
        );
        userMap = { ...userMap, ...extra };
      } catch (err) {
        console.error(
          chalk.red(
            `Cannot load user map file "${options.userMapFile}": ${err.message}`,
          ),
        );
        process.exit(1);
      }
    }

    try {
      await migrate(config, { ...options, userMap });
    } catch (err) {
      console.error(chalk.red(`\nMigration failed: ${err.message}`));
      if (process.env.DEBUG) console.error(err);
      process.exit(1);
    }
  });

program.parse(process.argv);
