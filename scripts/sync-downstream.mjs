#!/usr/bin/env node
// sync-downstream.mjs — copy framework-owned files from a didact checkout
// into a downstream site repository.
//
// The downstream repo stays standalone: nothing here runs during install,
// build or test. It is a maintainer tool for updating vendored copies from a
// committed didact sha, and the downstream copy (`scripts/sync-didact.mjs`)
// is itself synced from this file.
//
// Usage, from the downstream repo root:
//   node scripts/sync-didact.mjs            # write the sync
//   node scripts/sync-didact.mjs --check    # compare, write nothing
//
// Config (`.didact.json`):
//   source    didact checkout (default ../didact; DIDACT_DIR overrides)
//   ref       git revision to sync (default main); ignored by --check, which
//             verifies against the sha recorded in .didact-version
//   packages  didact package names, e.g. ["core", "kernel-python"]
//   exclude   top-level package entries that belong to the fork
//             (default ["test", "lesson", "dist", "node_modules"])
//   files     extra framework-owned files: [{ "from": "scripts/…", "to": "scripts/…" }]
//
// Owned entries are mirrored strictly: files in the didact sha replace the
// downstream copy, and a package entry that no longer exists upstream is
// removed below unless it is excluded. Excluded entries are never read or
// written, so a fork's tests, lesson and app stay its own.
//
// Files come from `git show <sha>:path`, never the working tree: uncommitted
// scratch files cannot leak in, and --check can verify an older sha.

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const root = process.cwd();
const argv = process.argv.slice(2);
const checkOnly = argv.includes('--check');
const allowDirty = argv.includes('--allow-dirty');
const configArg = flagValue('--config') ?? '.didact.json';
const refArg = flagValue('--ref');

const configPath = resolve(root, configArg);
if (!existsSync(configPath)) fail(`missing ${configArg} — run from the downstream repo root`);
const config = parseJson(configPath, configArg);
if (typeof config !== 'object' || config === null) fail(`${configArg} must contain an object`);
const source = resolve(
  root,
  process.env.DIDACT_DIR ?? config.source ?? '../didact',
);
if (!Array.isArray(config.packages) || config.packages.length === 0) {
  fail('config.packages must be a non-empty array');
}
if (!config.packages.every((name) => typeof name === 'string' && /^[a-z0-9-]+$/.test(name))) {
  fail('config.packages entries must be package names (core, kernel-python, …)');
}
if (config.exclude !== undefined && !Array.isArray(config.exclude)) {
  fail('config.exclude must be an array');
}
const packages = config.packages;
const exclude = new Set(config.exclude ?? ['test', 'lesson', 'dist', 'node_modules']);
if (!Array.isArray(config.files ?? [])) fail('config.files must be an array');
const extraFiles = config.files ?? [];
const versionPath = resolve(root, '.didact-version');
const version = existsSync(versionPath)
  ? parseJson(versionPath, '.didact-version')
  : null;
if (checkOnly && (typeof version !== 'object' || version === null || typeof version.sha !== 'string')) {
  fail('.didact-version has no sha — run `pnpm didact:sync` first');
}

try {
  git(['rev-parse', '--git-dir']);
} catch {
  fail(`not a didact checkout: ${source}`);
}

const sha = checkOnly
  ? version?.sha
  : resolveCommit(refArg ?? config.ref ?? 'main');
if (typeof sha !== 'string' || sha.length === 0) {
  fail(checkOnly
    ? 'no .didact-version sha — run `pnpm didact:sync` first'
    : 'could not resolve the didact revision');
}
if (!commitExists(sha)) {
  fail(`didact checkout ${source} has no commit ${sha} — fetch it or set DIDACT_DIR`);
}

if (!checkOnly) requireCleanWorktree(allowDirty);

const stage = mkdtempSync(join(tmpdir(), 'didact-sync-'));
try {
  const staged = stageTree(stage, sha);
  if (checkOnly) {
    const drift = compareTree(staged);
    if (drift.length > 0) {
      for (const line of drift) console.error(`drift: ${line}`);
      fail(`downstream differs from didact ${sha} (${drift.length} path${drift.length === 1 ? '' : 's'})`);
    }
    if (version?.packages?.join(',') !== packages.join(',')) {
      console.log(`sync: packages changed since the last sync (${version?.packages?.join(',') ?? 'none'} → ${packages.join(',')})`);
    }
    console.log(`sync: up to date with didact ${sha}`);
  } else {
    const { written, removed } = applyTree(staged);
    writeFileSync(
      versionPath,
      `${JSON.stringify({ sha, ref: refArg ?? config.ref ?? 'main', packages }, null, 2)}\n`,
    );
    console.log(`sync: didact ${refArg ?? config.ref ?? 'main'} → ${sha}`);
    console.log(`sync: ${written} owned entr${written === 1 ? 'y' : 'ies'} written, ${removed} stale entr${removed === 1 ? 'y' : 'ies'} removed`);
    console.log('sync: next: pnpm install && node scripts/sync-vendors.mjs && pnpm test');
  }
} finally {
  rmSync(stage, { recursive: true, force: true });
}

// ─── git ───────────────────────────────────────────────────────────────────

function git(args, encoding) {
  return execFileSync('git', args, {
    cwd: source,
    encoding,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 128 * 1024 * 1024,
  });
}

function resolveCommit(ref) {
  try {
    return String(git(['rev-parse', '--verify', `${ref}^{commit}`], 'utf8')).trim();
  } catch {
    fail(`cannot resolve didact ref "${ref}" in ${source}`);
  }
}

function commitExists(commit) {
  try {
    git(['cat-file', '-e', `${commit}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

function requireCleanWorktree(ignoreForkChanges) {
  const raw = execFileSync('git', ['status', '--porcelain', '-z'], {
    cwd: root,
    encoding: 'utf8',
  });
  const records = raw.split('\0');
  const paths = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (record === undefined || record.length < 4) continue;
    paths.push(record.slice(3));
    // A rename/copy record is followed by the source path, which carries no
    // XY prefix; both paths count as dirty.
    if ((record[0] === 'R' || record[0] === 'C') && i + 1 < records.length) {
      paths.push(records[++i]);
    }
  }
  const unique = [...new Set(paths)];
  const dirty = ignoreForkChanges
    ? unique.filter(isFrameworkPath)
    : unique;
  if (dirty.length > 0) {
    fail(`downstream has uncommitted framework changes: ${dirty.join(', ')} — commit or stash before syncing`);
  }
}

/** A path the sync can read or write: an owned package entry or a mapped
 *  file. Fork tests/lessons, the app and .didact-version (regenerated) are
 *  not counted, so --allow-dirty works during an in-progress update. */
function isFrameworkPath(path) {
  if (extraFiles.some((mapping) => mapping.to === path)) return true;
  for (const name of packages) {
    const prefix = `packages/${name}/`;
    if (!path.startsWith(prefix)) continue;
    const top = path.slice(prefix.length).split('/')[0];
    return top !== undefined && !exclude.has(top);
  }
  return false;
}

// ─── staging from the committed tree ───────────────────────────────────────

/** Extract owned files from <sha> into a staging tree. Returns the staging
 *  root and leaves `packages/<name>/<rel>` and mapped files in place. */
function stageTree(stageDir, commit) {
  for (const name of packages) {
    const prefix = `packages/${name}`;
    const files = String(
      git(['ls-tree', '-r', commit, '--', prefix], 'utf8'),
    ).split('\n').filter(Boolean).map((line) => {
      const tab = line.indexOf('\t');
      const mode = line.slice(0, tab).split(' ')[0];
      return { full: line.slice(tab + 1), mode };
    });
    if (files.length === 0) fail(`didact ${commit} has no ${prefix}`);

    for (const { full, mode } of files) {
      if (mode === '120000') fail(`didact ${commit} has symlink ${full}; symlinks are not supported`);
      const rel = full.slice(prefix.length + 1);
      const top = rel.split('/')[0];
      if (top === undefined || exclude.has(top)) continue;
      const body = git(['show', `${commit}:${full}`]);
      const dest = resolve(stageDir, 'packages', name, ...rel.split('/'));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, body);
      chmodSync(dest, mode === '100755' ? 0o755 : 0o644);
    }
  }

  for (const mapping of extraFiles) {
    if (typeof mapping?.from !== 'string' || typeof mapping?.to !== 'string') {
      fail('config.files entries need { from, to }');
    }
    let body;
    let mode = '100644';
    try {
      body = git(['show', `${commit}:${mapping.from}`]);
      const entry = String(git(['ls-tree', commit, '--', mapping.from], 'utf8')).trim();
      mode = entry.slice(0, entry.indexOf(' '));
      if (mode === '120000') fail(`didact ${commit} has symlink ${mapping.from}; symlinks are not supported`);
    } catch {
      fail(`didact ${commit} has no ${mapping.from}`);
    }
    const dest = resolve(stageDir, 'files', ...mapping.to.split('/'));
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, body);
    chmodSync(dest, mode === '100755' ? 0o755 : 0o644);
  }

  return {
    packages: packages.map((name) => ({
      name,
      dir: resolve(stageDir, 'packages', name),
    })),
    files: extraFiles.map((mapping) => ({
      to: mapping.to,
      staged: resolve(stageDir, 'files', ...mapping.to.split('/')),
    })),
  };
}

// ─── compare (--check) ────────────────────────────────────────────────────

function compareTree(staged) {
  const drift = [];
  for (const pkg of staged.packages) {
    const destDir = resolve(root, 'packages', pkg.name);
    if (!existsSync(destDir)) {
      drift.push(`packages/${pkg.name} missing`);
      continue;
    }
    const owned = existsSync(pkg.dir) ? readdirSync(pkg.dir) : [];
    for (const entry of readdirSync(destDir)) {
      if (owned.includes(entry) || exclude.has(entry)) continue;
      drift.push(`packages/${pkg.name}/${entry} is fork-only or stale`);
    }
    for (const entry of owned) {
      compareEntry(
        resolve(pkg.dir, entry),
        resolve(destDir, entry),
        `packages/${pkg.name}/${entry}`,
        drift,
      );
    }
  }
  for (const file of staged.files) {
    const dest = resolve(root, file.to);
    if (!existsSync(dest)) {
      drift.push(`${file.to} missing`);
      continue;
    }
    compareEntry(file.staged, dest, file.to, drift);
  }
  return drift;
}

function compareEntry(a, b, label, drift) {
  if (!existsSync(b)) {
    drift.push(`${label} missing`);
    return;
  }
  const sa = statSync(a);
  const sb = statSync(b);
  if (sa.isDirectory() !== sb.isDirectory()) {
    drift.push(`${label} changed kind`);
    return;
  }
  if (sa.isDirectory()) {
    const ae = readdirSync(a);
    const be = readdirSync(b);
    for (const entry of be) if (!ae.includes(entry)) drift.push(`${label}/${entry} is stale`);
    for (const entry of ae) compareEntry(resolve(a, entry), resolve(b, entry), `${label}/${entry}`, drift);
    return;
  }
  if ((sa.mode & 0o111) !== (sb.mode & 0o111)) drift.push(`${label} mode differs`);
  if (!readFileSync(a).equals(readFileSync(b))) drift.push(`${label} differs`);
}

// ─── apply (sync) ─────────────────────────────────────────────────────────

function applyTree(staged) {
  let written = 0;
  let removed = 0;

  for (const pkg of staged.packages) {
    const destDir = resolve(root, 'packages', pkg.name);
    mkdirSync(destDir, { recursive: true });
    const owned = existsSync(pkg.dir) ? readdirSync(pkg.dir) : [];
    for (const entry of readdirSync(destDir)) {
      if (owned.includes(entry) || exclude.has(entry)) continue;
      rmSync(resolve(destDir, entry), { recursive: true, force: true });
      removed += 1;
    }
    for (const entry of owned) {
      const dest = resolve(destDir, entry);
      rmSync(dest, { recursive: true, force: true });
      cpSync(resolve(pkg.dir, entry), dest, { recursive: true });
      written += 1;
    }
  }

  for (const file of staged.files) {
    const dest = resolve(root, file.to);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(file.staged, dest);
    chmodSync(dest, statSync(file.staged).mode & 0o777);
    written += 1;
  }

  return { written, removed };
}

// ─── cli ──────────────────────────────────────────────────────────────────

function flagValue(name) {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
}

function parseJson(path, label) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    fail(`cannot parse ${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function fail(message) {
  console.error(`sync: ${message}`);
  process.exit(1);
}
