#!/usr/bin/env node
// Fetches the third-party Solidity files of this package (lib/) from the Sourcify bundles named in
// sources.manifest.json and checks every file against the manifest.
//
//   node scripts/fetch-sources.mjs            download the bundles, verify them, write lib/
//   node scripts/fetch-sources.mjs --check    download the bundles and verify, without writing:
//                                             every bundle file has the recorded hash, the committed src/
//                                             equals the bundles apart from the one recorded line, and lib/
//                                             (when present) equals the bundles
//   node scripts/fetch-sources.mjs --offline  verify src/ and lib/ on disk against the manifest only
//
// Node built-ins only. Exits non-zero on any difference.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'sources.manifest.json'), 'utf8'));
const args = new Set(process.argv.slice(2));
const check = args.has('--check');
const offline = args.has('--offline');
for (const a of args) {
  if (a !== '--check' && a !== '--offline') fail(`unknown argument ${a}`);
}

const errors = [];
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

function fail(message) {
  console.error(`fetch-sources: ${message}`);
  process.exit(1);
}

/** Resolves a manifest path inside the package and refuses anything that would leave it. */
function resolveInside(relativePath) {
  if (!/^(src|lib)\/[A-Za-z0-9_.\-/]+\.sol$/.test(relativePath) || relativePath.includes('..')) {
    fail(`refusing path ${JSON.stringify(relativePath)}`);
  }
  const target = path.resolve(root, relativePath);
  if (!target.startsWith(root + path.sep)) fail(`refusing path ${JSON.stringify(relativePath)}`);
  return target;
}

async function fetchBundle(address) {
  const url = manifest.provenance.api.replace('<address>', address);
  let lastError;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const response = await fetch(url, { headers: { accept: 'application/json' } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      if (!body.sources || typeof body.sources !== 'object') throw new Error('no sources in the response');
      return body.sources;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
  }
  fail(`could not fetch ${address} from Sourcify: ${lastError.message}`);
}

/** Downloads every bundle and returns path -> content, after checking each file against the manifest. */
async function fetchAll() {
  const contents = new Map();
  for (const contract of manifest.provenance.contracts) {
    const sources = await fetchBundle(contract.address);
    const paths = Object.keys(sources);
    if (paths.length !== contract.fileCount) {
      errors.push(`${contract.name} ${contract.address}: ${paths.length} files, manifest says ${contract.fileCount}`);
    }
    for (const filePath of paths) {
      const content = sources[filePath].content;
      const recorded = manifest.files[filePath];
      if (!recorded) {
        errors.push(`${contract.name}: ${filePath} is not in the manifest`);
        continue;
      }
      const hash = sha256(content);
      const differs = contract.differs?.[filePath];
      if (differs) {
        // A superseded deployment was built from an older revision of this file.
        if (hash !== differs) errors.push(`${contract.name}: ${filePath} is neither revision recorded`);
        continue;
      }
      if (hash !== recorded.sha256) {
        errors.push(`${contract.name}: ${filePath} has sha256 ${hash}, manifest says ${recorded.sha256}`);
        continue;
      }
      if (!recorded.bundles.includes(contract.address) && !contract.superseded) {
        errors.push(`${contract.name}: ${filePath} is not recorded as part of this bundle`);
      }
      contents.set(filePath, content);
    }
    console.log(`  ${contract.name.padEnd(30)} ${contract.address}  ${paths.length} files`);
  }
  for (const filePath of Object.keys(manifest.files)) {
    if (!contents.has(filePath)) errors.push(`${filePath} is in the manifest but in no bundle`);
  }
  return contents;
}

function listSolidity(directory) {
  const found = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.sol')) found.push(path.relative(root, full).split(path.sep).join('/'));
    }
  };
  if (fs.existsSync(directory)) walk(directory);
  return found;
}

/** src/ on disk: every file has its recorded hash, the changed file differs by exactly the recorded line. */
function verifySrc(contents) {
  const { change } = manifest;
  const expected = Object.keys(manifest.files).filter((p) => p.startsWith('src/'));
  for (const filePath of expected) {
    const target = resolveInside(filePath);
    if (!fs.existsSync(target)) {
      errors.push(`${filePath} is missing`);
      continue;
    }
    const onDisk = fs.readFileSync(target, 'utf8');
    const hash = sha256(onDisk);
    if (filePath !== change.path) {
      if (hash !== manifest.files[filePath].sha256) errors.push(`${filePath} differs from the fetched source`);
      continue;
    }
    if (hash !== change.sha256After) errors.push(`${filePath} does not have the recorded hash after the change`);
    const ours = onDisk.split('\n');
    const restored = [...ours];
    if (ours[change.line - 1] !== change.to) errors.push(`${filePath}:${change.line} is not the recorded line`);
    restored[change.line - 1] = change.from;
    if (sha256(restored.join('\n')) !== change.sha256Before) {
      errors.push(`${filePath} differs from the fetched source in more than line ${change.line}`);
    }
    if (contents) {
      const theirs = contents.get(filePath)?.split('\n') ?? [];
      const different = [];
      for (let i = 0; i < Math.max(ours.length, theirs.length); i++) if (ours[i] !== theirs[i]) different.push(i + 1);
      if (different.length !== 1 || different[0] !== change.line || theirs[change.line - 1] !== change.from) {
        errors.push(`${filePath} differs from Sourcify at lines [${different.join(', ')}], expected only ${change.line}`);
      }
    }
  }
  for (const filePath of listSolidity(path.join(root, 'src'))) {
    if (!manifest.files[filePath]) errors.push(`${filePath} is not in the manifest`);
  }
  return expected.length;
}

/** lib/ on disk against the manifest. Returns how many files were present. */
function verifyLib(required) {
  let present = 0;
  for (const filePath of Object.keys(manifest.files).filter((p) => p.startsWith('lib/'))) {
    const target = resolveInside(filePath);
    if (!fs.existsSync(target)) {
      if (required) errors.push(`${filePath} is missing (run scripts/fetch-sources.mjs)`);
      continue;
    }
    present++;
    if (sha256(fs.readFileSync(target, 'utf8')) !== manifest.files[filePath].sha256) {
      errors.push(`${filePath} differs from the manifest`);
    }
  }
  return present;
}

function finish(summary) {
  if (errors.length) {
    for (const error of errors) console.error(`  DIFFERENT  ${error}`);
    fail(`${errors.length} difference(s)`);
  }
  console.log(summary);
}

if (offline) {
  const srcCount = verifySrc(null);
  const libCount = verifyLib(true);
  finish(`ok: ${srcCount} src files and ${libCount} lib files on disk match the manifest (one recorded line changed)`);
} else {
  console.log(`Fetching ${manifest.provenance.contracts.length} bundles from Sourcify (chain ${manifest.provenance.chainId})`);
  const contents = await fetchAll();
  const srcCount = verifySrc(contents);
  if (check) {
    const libCount = verifyLib(false);
    finish(
      `ok: ${contents.size} files match the manifest, ${srcCount} committed src files equal Sourcify apart from ` +
        `${manifest.change.path}:${manifest.change.line}, ${libCount} lib files on disk match`,
    );
  } else {
    if (errors.length) finish('');
    let written = 0;
    for (const [filePath, content] of contents) {
      if (!filePath.startsWith('lib/')) continue;
      const target = resolveInside(filePath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
      written++;
    }
    verifyLib(true);
    finish(`ok: wrote ${written} lib files, all verified against the manifest`);
  }
}
