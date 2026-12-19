// Stamps sw.js with a hash of its own code and the files it caches, so every change
// to the app or the worker reaches installed copies as a new version.
//   node scripts/stamp-version.mjs          update sw.js (run before committing app changes)
//   node scripts/stamp-version.mjs --check  fail if sw.js is out of date (used by CI)
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const workerUrl = new URL('sw.js', root);
const worker = await readFile(workerUrl, 'utf8');
const list = worker.match(/const assets = (\[[^\]]*\]);/);
const versionLine = /const version = '[^']*';/;
if (!list || !versionLine.test(worker)) throw new Error('sw.js needs a "const version" line and a "const assets" list.');
const assets = JSON.parse(list[1].replaceAll("'", '"'));
const files = [...new Set(assets.map(asset => asset === './' ? 'index.html' : asset.replace(/^\.\//, '')))].sort();
const hash = createHash('sha256');
for (const file of files) {
  let bytes = await readFile(new URL(file, root));
  // Git on Windows may check text files out with CRLF line endings. Hash them the same everywhere.
  if (!/\.(png|ico|jpe?g|webp|gif)$/i.test(file)) bytes = Buffer.from(bytes.toString('utf8').replaceAll('\r\n', '\n'));
  hash.update(file + '\0').update(bytes).update('\0');
}
// The worker's own code, without its version line.
hash.update('sw.js\0').update(worker.replaceAll('\r\n', '\n').replace(versionLine, ''));
const version = hash.digest('hex').slice(0, 12);
const stamped = worker.replace(versionLine, `const version = '${version}';`);
if (process.argv.includes('--check')) {
  if (stamped !== worker) {
    console.error(`sw.js is out of date. Run: node scripts/stamp-version.mjs (expected version ${version})`);
    process.exit(1);
  }
  console.log(`sw.js version ${version} is current.`);
} else if (stamped !== worker) {
  await writeFile(workerUrl, stamped);
  console.log(`Stamped sw.js with version ${version}.`);
} else {
  console.log(`sw.js version ${version} is already current.`);
}
