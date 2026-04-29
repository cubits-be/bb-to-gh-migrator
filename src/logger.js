'use strict';
const chalk = require('chalk');

const log = {
  info: (msg) => console.log(chalk.cyan('ℹ'), msg),
  success: (msg) => console.log(chalk.green('✓'), msg),
  warn: (msg) => console.log(chalk.yellow('⚠'), msg),
  error: (msg) => console.error(chalk.red('✗'), msg),
  skip: (msg) => console.log(chalk.gray('–'), msg),
  dryRun: (msg) => console.log(chalk.magenta('[DRY RUN]'), msg),
  step: (current, total, msg) =>
    console.log(chalk.blue(`[${current}/${total}]`), msg),
};

module.exports = log;
