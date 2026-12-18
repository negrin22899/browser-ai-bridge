const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const stage = path.join(root, 'tmp', 'desktop-runtime');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

function expand(pattern) {
  let dirs = [root];
  for (const part of pattern.split('/')) {
    dirs = dirs.flatMap((dir) => part === '*'
      ? fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => path.join(dir, entry.name))
      : [path.join(dir, part)]).filter((dir) => fs.existsSync(dir));
  }
  return dirs;
}
const excluded = new Set(manifest.workspaces.filter((p) => p.startsWith('!')).flatMap((p) => expand(p.slice(1))));
const workspaces = [...new Set(manifest.workspaces.filter((p) => !p.startsWith('!')).flatMap(expand))]
  .filter((dir) => !excluded.has(dir) && fs.existsSync(path.join(dir, 'package.json')));
// Delete only the generated staging directory, never a source or arbitrary path.
if (path.dirname(stage) !== path.join(root, 'tmp')) throw new Error('Invalid staging directory');
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });
for (const file of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(root, file), path.join(stage, file));
for (const dir of workspaces) {
  const target = path.join(stage, path.relative(root, dir));
  fs.mkdirSync(target, { recursive: true });
  fs.copyFileSync(path.join(dir, 'package.json'), path.join(target, 'package.json'));
  if (fs.existsSync(path.join(dir, 'dist'))) fs.cpSync(path.join(dir, 'dist'), path.join(target, 'dist'), {
    recursive: true, filter: (source) => !/\.(test|spec)\./.test(source),
  });
}
const npmCli = process.env.npm_execpath || require.resolve('npm/bin/npm-cli.js');
execFileSync(process.execPath, [npmCli, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
  cwd: stage, stdio: 'inherit', windowsHide: true,
});
// Replace workspace junctions with physical packages before shipping the directory.
for (const dir of workspaces) {
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const target = path.join(stage, 'node_modules', pkg.name);
  const rel = path.relative(stage, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('Invalid runtime package path');
  if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(path.join(stage, path.relative(root, dir)), target, { recursive: true, dereference: true });
}
for (const name of ['vitest', 'typescript', 'electron', 'electron-builder']) {
  if (fs.existsSync(path.join(stage, 'node_modules', name))) throw new Error(`Development dependency leaked into runtime: ${name}`);
}
const cli = path.join(stage, 'node_modules', '@bab', 'cli', 'dist', 'index.js');
execFileSync(process.execPath, [cli, '--version'], { cwd: stage, stdio: 'inherit', windowsHide: true });
console.log(`Prepared production runtime: ${stage}`);
