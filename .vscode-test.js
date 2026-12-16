// .vscode-test.js
const path = require('node:path');
const { defineConfig } = require('@vscode/test-cli');

// Disable all other extensions during tests
const launchArgs = ['--disable-extensions'];

// VS Code listens on a socket in its user data folder, and macOS allows only 103 characters for
// the socket's path. The default folder, .vscode-test/user-data, is too deep in a self-hosted
// runner's work folder, so use the runner's temporary folder, which is emptied for each job.
if (process.platform === 'darwin' && process.env.RUNNER_TEMP) {
  launchArgs.push(`--user-data-dir=${path.join(process.env.RUNNER_TEMP, 'vscode-user-data')}`);
}

module.exports = defineConfig({
  label: 'Home Assistant Extension Tests',
  files: 'out/test/**/*.test.js',
  workspaceFolder: './test-workspace',
  mocha: {
    ui: 'tdd',
    timeout: 20000,
    color: true
  },
  // Use stable version of VS Code
  version: 'stable',
  // Use Insiders version for development (uncomment to use Insiders)
  // version: 'insiders',
  launchArgs
});
