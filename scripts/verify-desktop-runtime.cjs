const fs = require('node:fs');
const path = require('node:path');

module.exports = async function verifyDesktopRuntime(context) {
  const resources = context.electronPlatformName === 'darwin'
    ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : path.join(context.appOutDir, 'resources');
  const modules = path.join(resources, 'runtime', 'node_modules');
  for (const file of ['@bab/cli/dist/index.js', '@bab/cli/dist/runtime-config.js', '@bab/cli/dist/custom-site.js',
    '@bab/playwright-provider/dist/browsers.js', '@bab/api/dist/index.js', 'playwright-core/package.json']) {
    if (!fs.existsSync(path.join(modules, file))) throw new Error(`Packaged runtime is incomplete: ${file}`);
  }
  for (const name of ['vitest', 'typescript', 'electron-builder']) {
    if (fs.existsSync(path.join(modules, name))) throw new Error(`Packaged a development dependency: ${name}`);
  }
  console.log('Verified packaged production runtime');
};
