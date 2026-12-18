const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const root = path.resolve(__dirname, '..');
const dir = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, 'apps', 'desktop', 'release');
const version = require('../apps/desktop/package.json').version;
const entries = fs.readdirSync(dir);
const metadata = entries.filter((file) => /^latest.*\.yml$/.test(file));
const installers = {
  win32: `Browser-AI-Bridge-${version}-win-x64.exe`,
  darwin: `Browser-AI-Bridge-${version}-mac-arm64.dmg`,
  linux: `Browser-AI-Bridge-${version}-linux-x86_64.AppImage`,
};
const required = process.argv.includes('--all') ? Object.values(installers) : [installers[process.platform]];
for (const name of required) {
  if (!entries.includes(name) || !fs.statSync(path.join(dir, name)).size) throw new Error(`Missing download: ${name}`);
}
if (process.argv.includes('--all')) {
  for (const name of ['latest.yml', 'latest-mac.yml', 'latest-linux.yml']) {
    if (!metadata.includes(name)) throw new Error(`Missing updater metadata: ${name}`);
  }
}
if (!metadata.length) throw new Error('No update metadata generated');
for (const file of metadata) {
  const text = fs.readFileSync(path.join(dir, file), 'utf8');
  const value = (key) => text.match(new RegExp(`^${key}: (.+)$`, 'm'))?.[1]?.trim().replace(/^['"]|['"]$/g, '');
  if (value('version') !== version) throw new Error(`Stale update metadata: ${file}`);
  const name = value('path');
  if (!name || path.basename(name) !== name) throw new Error(`Invalid update artifact path: ${name}`);
  const artifact = path.join(dir, name);
  if (!fs.existsSync(artifact)) throw new Error(`Update metadata points to a missing artifact: ${name}`);
  const bytes = fs.readFileSync(artifact);
  if (createHash('sha512').update(bytes).digest('base64') !== value('sha512')) throw new Error(`Update checksum mismatch: ${name}`);
  console.log(`Verified release ${version}: ${name}`);
}

for (const name of entries.filter((file) => /\.(exe|dmg|zip|AppImage|deb)$/.test(file))) {
  if (!name.startsWith(`Browser-AI-Bridge-${version}-`)) throw new Error(`Unexpected installer filename: ${name}`);
  const artifact = path.join(dir, name);
  const sha256 = createHash('sha256').update(fs.readFileSync(artifact)).digest('hex');
  const line = `${sha256}  ${name}\n`;
  if (process.argv.includes('--all')) {
    if (fs.readFileSync(`${artifact}.sha256`, 'utf8') !== line) throw new Error(`Invalid SHA-256: ${name}`);
  } else {
    fs.writeFileSync(`${artifact}.sha256`, line);
  }
}
