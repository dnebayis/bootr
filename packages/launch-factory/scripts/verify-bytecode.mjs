#!/usr/bin/env node
// Proves two things about this package's Solidity sources, and exits non-zero if either fails.
//
//   (a) The sources as fetched (the one changed line restored, in a temporary copy that is never committed)
//       compile, with this package's foundry.toml, to the bytecode that is deployed on Base. Runtime code is
//       compared byte for byte with eth_getCode, metadata hash included; only immutable values and the linked
//       library address are masked. Creation code is compared with the input of each deployment transaction.
//   (b) The sources as committed compile to the same bytecode as (a) for every contract, except the factory,
//       which differs only at the address-suffix constant (once in its getter, once in the check) and at its
//       metadata hash.
//   It also checks that the package's own out/, when built, holds exactly the build from (b).
//
//   node scripts/verify-bytecode.mjs [--keep]
//
// Needs forge, lib/ (scripts/fetch-sources.mjs) and a Base RPC: BASE_RPC_URL, or a public endpoint.
// Builds run one after the other. Node built-ins only.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'sources.manifest.json'), 'utf8'));
const keep = process.argv.includes('--keep');
const rpcUrl = process.env.BASE_RPC_URL || 'https://base-rpc.publicnode.com';
const CREATE2_DEPLOYER = '0x4e59b44847b379578588920ca78fbf26c0b4956c';
const ADAPTER = 'MetaDexSwapXLaunchBuyAdapter';
const FACTORY = 'TaxRWAERC20LaunchpadFactory';
// The suffix constant appears in the compiled factory in two shapes: as itself (the public getter), and as
// suffix - 1 followed by NOT and ADD, which is how the optimizer writes "subtract the suffix" in the check
// `(address & 0xffff) != TOKEN_ADDRESS_SUFFIX`.
const SUFFIX_SHAPES = [
  { name: 'getter', before: Buffer.from('61cccc', 'hex'), after: Buffer.from('61bbbb', 'hex') },
  { name: 'check', before: Buffer.from('61cccb1901', 'hex'), after: Buffer.from('61bbba1901', 'hex') },
];

const failures = [];
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const hex = (buffer) => '0x' + buffer.toString('hex');

function die(message) {
  console.error(`verify-bytecode: ${message}`);
  process.exit(1);
}

// ---------------------------------------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------------------------------------

/** Copies foundry.toml and exactly the manifest's files into `target`; restores the changed line if asked. */
function writeTree(target, pristine) {
  fs.mkdirSync(target, { recursive: true });
  fs.copyFileSync(path.join(root, 'foundry.toml'), path.join(target, 'foundry.toml'));
  for (const [filePath, recorded] of Object.entries(manifest.files)) {
    let content = fs.readFileSync(path.join(root, filePath), 'utf8');
    if (filePath === manifest.change.path) {
      if (sha256(content) !== manifest.change.sha256After) die(`${filePath} is not the recorded changed file`);
      if (pristine) {
        const lines = content.split('\n');
        if (lines[manifest.change.line - 1] !== manifest.change.to) die(`${filePath}: unexpected changed line`);
        lines[manifest.change.line - 1] = manifest.change.from;
        content = lines.join('\n');
        if (sha256(content) !== manifest.change.sha256Before) die(`${filePath}: restoring the line did not work`);
      }
    } else if (sha256(content) !== recorded.sha256) {
      die(`${filePath} differs from the manifest (run scripts/fetch-sources.mjs --offline)`);
    }
    const destination = path.join(target, filePath);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, content);
  }
}

function forgeBuild(directory, profile, extraArgs = []) {
  const env = { ...process.env, FOUNDRY_PROFILE: profile, FOUNDRY_DISABLE_NIGHTLY_WARNING: '1' };
  try {
    execFileSync('forge', ['build', '--root', directory, '--force', ...extraArgs], { env, stdio: 'pipe' });
  } catch (error) {
    die(`forge build failed in ${directory} (profile ${profile}):\n${error.stderr || error.message}`);
  }
}

/** Every artifact with bytecode in an out directory, keyed by "File.sol:Contract". */
function readArtifacts(outDirectory) {
  const artifacts = new Map();
  for (const folder of fs.readdirSync(outDirectory)) {
    const full = path.join(outDirectory, folder);
    if (!folder.endsWith('.sol') || !fs.statSync(full).isDirectory()) continue;
    for (const file of fs.readdirSync(full)) {
      if (!file.endsWith('.json')) continue;
      const artifact = JSON.parse(fs.readFileSync(path.join(full, file), 'utf8'));
      artifacts.set(`${folder}:${file.slice(0, -5)}`, artifact);
    }
  }
  return artifacts;
}

function artifactOf(artifacts, contract) {
  const [file, name] = contract.fullyQualifiedName.split(':');
  const artifact = artifacts.get(`${path.basename(file)}:${name}`);
  if (!artifact) die(`no artifact for ${contract.fullyQualifiedName}`);
  const version = artifact.metadata?.compiler?.version;
  if (version !== contract.compilerVersion) die(`${name} was built with solc ${version}, not ${contract.compilerVersion}`);
  return artifact;
}

/** Hex with `__$…$__` link placeholders -> bytes, placeholders zeroed. */
function toBytes(object) {
  return Buffer.from(object.slice(2).replace(/__\$[0-9a-f]{34}\$__/g, '0'.repeat(40)), 'hex');
}

// ---------------------------------------------------------------------------------------------------------
// Chain
// ---------------------------------------------------------------------------------------------------------

let rpcId = 0;
async function rpc(method, params) {
  let lastError;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const response = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      if (body.error) throw new Error(body.error.message);
      return body.result;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 800 * attempt));
    }
  }
  // The URL may carry a key, so it is never printed.
  die(`RPC ${method} failed: ${lastError.message}`);
}

// ---------------------------------------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------------------------------------

/**
 * Compares compiled code with deployed code. Immutable slots and link references are masked, but each must
 * hold one consistent value. Returns { equal, immutables, libraries, detail }.
 */
function compareWithChain(compiled, deployed, immutableReferences, linkReferences, ownAddress) {
  if (compiled.length !== deployed.length) {
    return { equal: false, detail: `length ${compiled.length} built, ${deployed.length} deployed` };
  }
  const masked = Buffer.from(deployed);
  const immutables = {};
  for (const [id, references] of Object.entries(immutableReferences || {})) {
    for (const { start, length } of references) {
      const value = hex(deployed.subarray(start, start + length));
      if (!compiled.subarray(start, start + length).every((byte) => byte === 0)) {
        return { equal: false, detail: `immutable ${id} is not a blank slot in the build` };
      }
      if (immutables[id] !== undefined && immutables[id] !== value) {
        return { equal: false, detail: `immutable ${id} holds two different values on chain` };
      }
      immutables[id] = value;
      masked.fill(0, start, start + length);
    }
  }
  // A library guards against direct calls with its own address, which solc reports as an immutable.
  const guard = immutables.library_deploy_address;
  if (guard !== undefined && BigInt(guard) !== BigInt(ownAddress)) {
    return { equal: false, detail: 'library self-address does not match' };
  }
  const libraries = {};
  for (const [file, byName] of Object.entries(linkReferences || {})) {
    for (const [name, references] of Object.entries(byName)) {
      const key = `${file}:${name}`;
      for (const { start, length } of references) {
        const value = hex(deployed.subarray(start, start + length));
        if (libraries[key] !== undefined && libraries[key] !== value) {
          return { equal: false, detail: `library ${name} is linked at two different addresses` };
        }
        libraries[key] = value;
        masked.fill(0, start, start + length);
      }
    }
  }
  for (let i = 0; i < compiled.length; i++) {
    if (compiled[i] !== masked[i]) return { equal: false, detail: `first difference at byte ${i}` };
  }
  return { equal: true, immutables, libraries };
}

/** The 34-byte IPFS multihash inside the CBOR metadata that ends a contract's runtime code. */
function metadataHash(runtime) {
  const length = runtime.readUInt16BE(runtime.length - 2);
  const auxdata = runtime.subarray(runtime.length - 2 - length);
  const marker = Buffer.from('6469706673582212', 'hex'); // text(4) "ipfs", bytes(34), then the multihash, which starts 0x12
  const at = auxdata.indexOf(marker);
  if (at < 0) die('no IPFS metadata hash at the end of the runtime code');
  return auxdata.subarray(at + 7, at + 7 + 34);
}

/**
 * Explains every byte that differs between two builds of the same contract. Allowed: the contract's own
 * metadata hash, and (when `allowSuffix`) the suffix constant in the shapes listed in SUFFIX_SHAPES.
 * Returns { ok, metadataSites, suffixSites: { getter, check }, detail }.
 */
function explainDifference(before, after, hashBefore, hashAfter, allowSuffix) {
  if (before.length !== after.length) return { ok: false, detail: `length ${before.length} vs ${after.length}` };
  const allowed = new Uint8Array(before.length);
  let metadataSites = 0;
  const suffixSites = { getter: 0, check: 0 };
  for (let at = before.indexOf(hashBefore); at >= 0; at = before.indexOf(hashBefore, at + 1)) {
    if (after.subarray(at, at + 34).equals(hashAfter)) {
      allowed.fill(1, at, at + 34);
      metadataSites++;
    }
  }
  if (allowSuffix) {
    for (const shape of SUFFIX_SHAPES) {
      for (let at = before.indexOf(shape.before); at >= 0; at = before.indexOf(shape.before, at + 1)) {
        if (!after.subarray(at, at + shape.after.length).equals(shape.after)) continue;
        if (allowed[at + 1] || allowed[at + 2]) continue;
        allowed.fill(1, at + 1, at + 3); // the two constant bytes behind the PUSH2 opcode
        suffixSites[shape.name]++;
      }
    }
  }
  for (let i = 0; i < before.length; i++) {
    if (before[i] !== after[i] && !allowed[i]) return { ok: false, detail: `unexplained difference at byte ${i}` };
  }
  return { ok: true, metadataSites, suffixSites };
}

function printTable(title, header, rows) {
  const widths = header.map((cell, column) => Math.max(cell.length, ...rows.map((row) => String(row[column]).length)));
  const line = (cells) => cells.map((cell, column) => String(cell).padEnd(widths[column])).join('  ').trimEnd();
  console.log(`\n${title}`);
  console.log(line(header));
  console.log(widths.map((width) => '-'.repeat(width)).join('  '));
  for (const row of rows) console.log(line(row));
}

// ---------------------------------------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------------------------------------

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-factory-verify-'));
const pristineDirectory = path.join(work, 'pristine');
const oursDirectory = path.join(work, 'ours');
try {
  console.log(`RPC: ${process.env.BASE_RPC_URL ? 'BASE_RPC_URL from the environment' : rpcUrl}`);
  const chainId = Number(await rpc('eth_chainId', []));
  if (chainId !== manifest.provenance.chainId) die(`the RPC is chain ${chainId}, not ${manifest.provenance.chainId}`);
  const block = Number(await rpc('eth_blockNumber', []));

  console.log('Building the sources as fetched (changed line restored) ...');
  writeTree(pristineDirectory, true);
  forgeBuild(pristineDirectory, 'default');
  console.log('Building the live launch-buy adapter with its own remapping list ...');
  forgeBuild(pristineDirectory, 'adapter', [
    '--out', path.join(pristineDirectory, 'out-adapter'),
    '--cache-path', path.join(pristineDirectory, 'cache-adapter'),
    `src/${ADAPTER}.sol`,
  ]);
  console.log('Building the sources as committed ...');
  writeTree(oursDirectory, false);
  forgeBuild(oursDirectory, 'default');

  const pristine = readArtifacts(path.join(pristineDirectory, 'out'));
  const pristineAdapter = readArtifacts(path.join(pristineDirectory, 'out-adapter'));
  const ours = readArtifacts(path.join(oursDirectory, 'out'));

  // ---- (a) fetched sources against the chain ----
  const rowsA = [];
  const linkedLibraries = new Set();
  for (const contract of manifest.provenance.contracts) {
    if (contract.superseded) {
      rowsA.push([contract.name, contract.address, 'not built', 'not built', '', 'superseded, built from an older file']);
      continue;
    }
    const usesOwnProfile = contract.name === ADAPTER;
    const artifact = artifactOf(usesOwnProfile ? pristineAdapter : pristine, contract);
    const deployed = Buffer.from((await rpc('eth_getCode', [contract.address, 'latest'])).slice(2), 'hex');
    const runtime = compareWithChain(
      toBytes(artifact.deployedBytecode.object),
      deployed,
      artifact.deployedBytecode.immutableReferences,
      artifact.deployedBytecode.linkReferences,
      contract.address,
    );
    let runtimeCell = 'EXACT';
    const notes = [];
    if (!runtime.equal) {
      runtimeCell = 'DIFFERENT';
      failures.push(`${contract.name} runtime: ${runtime.detail}`);
      notes.push(runtime.detail);
    } else {
      for (const address of Object.values(runtime.libraries)) linkedLibraries.add(address.toLowerCase());
      const immutableCount = Object.keys(runtime.immutables).length;
      const libraryCount = Object.keys(runtime.libraries).length;
      if (libraryCount) notes.push(`library ${Object.values(runtime.libraries).join(', ')}`);
      notes.unshift(`${immutableCount} immutable${immutableCount === 1 ? '' : 's'} masked`);
    }

    let creationCell;
    if (!contract.deployment.transactionHash) {
      creationCell = 'inside factory';
      notes.push('created by the factory constructor');
    } else {
      const transaction = await rpc('eth_getTransactionByHash', [contract.deployment.transactionHash]);
      if (!transaction) die(`deployment transaction of ${contract.name} not found`);
      let input = Buffer.from(transaction.input.slice(2), 'hex');
      if (transaction.to && transaction.to.toLowerCase() === CREATE2_DEPLOYER) {
        input = input.subarray(32); // salt
        notes.push('CREATE2');
      } else if (transaction.to) {
        die(`${contract.name} was deployed through an unknown contract ${transaction.to}`);
      }
      const creation = toBytes(artifact.bytecode.object);
      const result = compareWithChain(
        creation,
        input.subarray(0, creation.length),
        {},
        artifact.bytecode.linkReferences,
        contract.address,
      );
      if (result.equal) {
        creationCell = 'EXACT';
        notes.push(`${input.length - creation.length} bytes of constructor arguments`);
      } else {
        creationCell = 'DIFFERENT';
        failures.push(`${contract.name} creation: ${result.detail}`);
      }
    }
    rowsA.push([contract.name, contract.address, runtimeCell, creationCell, deployed.length, notes.join('; ')]);
  }
  const libraryEntry = manifest.provenance.contracts.find((c) => c.name === 'TaxLaunchOperations');
  for (const address of linkedLibraries) {
    if (address !== libraryEntry.address.toLowerCase()) failures.push(`linked library ${address} is not ${libraryEntry.address}`);
  }
  printTable(
    `(a) Sources as fetched, built here, against Base at block ${block}`,
    ['contract', 'address', 'runtime', 'creation', 'bytes', 'notes'],
    rowsA,
  );

  // ---- (b) committed sources against fetched sources ----
  const rowsB = [];
  const names = new Set([...pristine.keys(), ...ours.keys()]);
  let identical = 0;
  for (const name of [...names].sort()) {
    const before = pristine.get(name);
    const after = ours.get(name);
    if (!before || !after) {
      failures.push(`${name} exists in only one build`);
      continue;
    }
    const sameCreation = before.bytecode.object === after.bytecode.object;
    const sameRuntime = before.deployedBytecode.object === after.deployedBytecode.object;
    if (sameCreation && sameRuntime) {
      identical++;
      continue;
    }
    if (name !== `${FACTORY}.sol:${FACTORY}`) {
      failures.push(`${name} differs between the fetched and the committed sources`);
      rowsB.push([name, 'DIFFERENT', 'DIFFERENT', 'only the factory may differ']);
      continue;
    }
    const hashBefore = metadataHash(toBytes(before.deployedBytecode.object));
    const hashAfter = metadataHash(toBytes(after.deployedBytecode.object));
    const cells = [];
    for (const [label, a, b] of [
      ['runtime', before.deployedBytecode.object, after.deployedBytecode.object],
      ['creation', before.bytecode.object, after.bytecode.object],
    ]) {
      const result = explainDifference(toBytes(a), toBytes(b), hashBefore, hashAfter, true);
      if (!result.ok || result.suffixSites.getter !== 1 || result.suffixSites.check !== 1 || result.metadataSites !== 1) {
        failures.push(`${name} ${label}: ${result.detail || 'expected the suffix in its getter and its check, and one metadata hash'}`);
        cells.push('DIFFERENT');
      } else {
        cells.push('suffix getter + suffix check + metadata hash');
      }
    }
    rowsB.push([name, ...cells, `0xcccc -> 0xbbbb, nothing else; metadata ${hex(hashBefore.subarray(2, 6))}… -> ${hex(hashAfter.subarray(2, 6))}…`]);
  }
  rowsB.push([`${identical} other artifacts`, 'IDENTICAL', 'IDENTICAL', 'every other contract, library and interface']);

  // The adapter this package deploys is the default-profile build: same code, another metadata hash.
  const adapterKey = `${ADAPTER}.sol:${ADAPTER}`;
  const adapterExact = pristineAdapter.get(adapterKey);
  const adapterOurs = ours.get(adapterKey);
  const adapterHashBefore = metadataHash(toBytes(adapterExact.deployedBytecode.object));
  const adapterHashAfter = metadataHash(toBytes(adapterOurs.deployedBytecode.object));
  const adapterCells = [];
  for (const [label, a, b] of [
    ['runtime', adapterExact.deployedBytecode.object, adapterOurs.deployedBytecode.object],
    ['creation', adapterExact.bytecode.object, adapterOurs.bytecode.object],
  ]) {
    const result = explainDifference(toBytes(a), toBytes(b), adapterHashBefore, adapterHashAfter, false);
    if (!result.ok || result.metadataSites !== 1) {
      failures.push(`${ADAPTER} ${label}: ${result.detail || 'expected one metadata hash'}`);
      adapterCells.push('DIFFERENT');
    } else {
      adapterCells.push('metadata hash only');
    }
  }
  rowsB.push([`${adapterKey} (as deployed on chain)`, ...adapterCells, 'this package builds it with the default remapping list']);
  printTable(
    '(b) Sources as committed against sources as fetched',
    ['artifact', 'runtime', 'creation', 'notes'],
    rowsB,
  );

  // The package's own out/ is what the deploy script and the tests use. When it exists it must hold the
  // build that was just checked.
  const packageOut = path.join(root, 'out');
  if (fs.existsSync(packageOut)) {
    const built = readArtifacts(packageOut);
    let matching = 0;
    const stale = [];
    for (const [name, artifact] of ours) {
      const other = built.get(name);
      if (
        other &&
        other.bytecode.object === artifact.bytecode.object &&
        other.deployedBytecode.object === artifact.deployedBytecode.object
      ) {
        matching++;
      } else {
        stale.push(name);
      }
    }
    if (stale.length) {
      failures.push(`out/ does not hold this build for ${stale.join(', ')} (run forge build)`);
    }
    console.log(`\nout/ of this package: ${matching} of ${ours.size} artifacts identical to the build checked above`);
  } else {
    console.log('\nout/ of this package: not built');
  }

  if (failures.length) {
    console.error(`\nFAILED: ${failures.length} unexplained difference(s)`);
    for (const failure of failures) console.error(`  ${failure}`);
    process.exitCode = 1;
  } else {
    console.log('\nOK: the fetched sources reproduce the deployed bytecode, and the committed sources differ only in the suffix constant.');
  }
} finally {
  if (keep) console.log(`build directories kept in ${work}`);
  else fs.rmSync(work, { recursive: true, force: true });
}
