// make.fun entrypoint: copy the repository's BOUNTY.json to /output/BOUNTY.json.
//
// The house reads BOUNTY.json from the submitted repository to look up the bounties
// this entry names, and its sealed scorer reads the copy in /output. The only job of
// this program is therefore to hand that file over faithfully: same bounties, valid
// shape, deterministic bytes, no network, no wall clock, no files outside the
// repository except the two directories the harness provides.
//
// Behaviour:
//   * reads BOUNTY.json from $MAKEFUN_BOT_DIR (default /bot, falling back to the
//     current directory when /bot does not exist so the program can be run by hand);
//   * validates the document shape the gate accepts: a JSON object naming either
//     "bounties" (1..100 non-empty strings of at most 2048 chars) or "url" (a single
//     non-empty string), never both;
//   * removes exact duplicate bounty items while preserving first-seen order, since
//     the house reads a bounty named twice once anyway;
//   * writes the result atomically to $MAKEFUN_OUTPUT_DIR/BOUNTY.json (default
//     /output), compact JSON plus a trailing newline, and prints nothing on success.
//
// Outside the grader's container:
//   mkdir -p out && MAKEFUN_BOT_DIR=. MAKEFUN_OUTPUT_DIR=out node main.ts

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** The gate refuses a BOUNTY.json over this size. */
const MAX_INPUT_BYTES = 16384;
/** A single bounty item (address, slug or id) may be at most this long. */
const MAX_ITEM_CHARS = 2048;
/** The bounty file may name at most this many bounties. */
const MAX_BOUNTIES = 100;

/** Raised for every expected failure; the message is shown on stderr. */
class EntryError extends Error {}

/** First existing directory among the candidates, or null. */
function firstExistingDirectory(candidates: readonly string[]): string | null {
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isDirectory()) {
        return candidate;
      }
    } catch {
      // An unreadable candidate is simply not usable; try the next one.
    }
  }
  return null;
}

/** Where the repository's BOUNTY.json lives. */
function findBotDirectory(): string {
  const fromEnv = process.env.MAKEFUN_BOT_DIR;
  const candidates: string[] = [];
  if (fromEnv && fromEnv.length > 0) {
    candidates.push(fromEnv);
  }
  candidates.push('/bot', process.cwd());
  const directory = firstExistingDirectory(candidates);
  if (directory === null) {
    throw new EntryError(
      `no bot directory found (looked in ${candidates.map((c) => JSON.stringify(c)).join(', ')})`,
    );
  }
  return directory;
}

/** Where the copy is written. */
function findOutputDirectory(): string {
  const fromEnv = process.env.MAKEFUN_OUTPUT_DIR;
  const configured = fromEnv && fromEnv.length > 0 ? fromEnv : '/output';
  return resolve(configured);
}

/** Read the repository's BOUNTY.json as text, enforcing the size cap. */
function readBountyText(botDirectory: string): string {
  const path = join(botDirectory, 'BOUNTY.json');
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (err) {
    throw new EntryError(`BOUNTY.json could not be read from ${path}: ${(err as Error).message}`);
  }
  if (bytes.byteLength > MAX_INPUT_BYTES) {
    throw new EntryError(
      `BOUNTY.json is ${bytes.byteLength} bytes; the gate accepts at most ${MAX_INPUT_BYTES}`,
    );
  }
  try {
    // A UTF-8 BOM is not part of the JSON document; the gate does not want it either.
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '');
  } catch (err) {
    throw new EntryError(`BOUNTY.json is not valid UTF-8: ${(err as Error).message}`);
  }
}

/** True when the value is a plain JSON object (not null, not an array). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Check and normalise the bounty list. Only shape is checked here, deliberately:
 * the house is the authority on whether an address, slug or id exists and is
 * eligible, and a placeholder must round-trip unchanged rather than be refused
 * by a guess made locally.
 */
function normaliseBounties(items: unknown): string[] {
  if (!Array.isArray(items)) {
    throw new EntryError('"bounties" must be a JSON array');
  }
  if (items.length === 0) {
    throw new EntryError('"bounties" must name at least one bounty');
  }
  if (items.length > MAX_BOUNTIES) {
    throw new EntryError(`"bounties" names ${items.length} bounties; at most ${MAX_BOUNTIES} are read`);
  }
  const seen = new Set<string>();
  const output: string[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (typeof item !== 'string') {
      throw new EntryError(`"bounties"[${index}] must be a string`);
    }
    const name = item.trim();
    if (name.length === 0) {
      throw new EntryError(`"bounties"[${index}] is empty`);
    }
    // Count characters, not UTF-16 code units, so the cap means the same thing
    // to this program as it does to the gate.
    if ([...name].length > MAX_ITEM_CHARS) {
      throw new EntryError(`"bounties"[${index}] is longer than ${MAX_ITEM_CHARS} characters`);
    }
    if (seen.has(name)) {
      continue;
    }
    seen.add(name);
    output.push(name);
  }
  return output;
}

/** Validate one named URL and return it normalised. */
function normaliseUrl(value: unknown): string {
  if (typeof value !== 'string') {
    throw new EntryError('"url" must be a string');
  }
  const url = value.trim();
  if (url.length === 0) {
    throw new EntryError('"url" is empty');
  }
  if ([...url].length > MAX_ITEM_CHARS) {
    throw new EntryError(`"url" is longer than ${MAX_ITEM_CHARS} characters`);
  }
  return url;
}

/**
 * Parse and validate the document. Unknown top-level keys are preserved in their
 * original order so the program never silently drops data it does not understand;
 * the two recognised forms are normalised.
 */
function normaliseDocument(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new EntryError(`BOUNTY.json is not valid JSON: ${(err as Error).message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new EntryError('BOUNTY.json must hold a JSON object');
  }
  const hasBounties = Object.prototype.hasOwnProperty.call(parsed, 'bounties');
  const hasUrl = Object.prototype.hasOwnProperty.call(parsed, 'url');
  if (hasBounties && hasUrl) {
    throw new EntryError('BOUNTY.json names both "bounties" and "url"; the gate accepts only one');
  }
  if (!hasBounties && !hasUrl) {
    throw new EntryError('BOUNTY.json names neither "bounties" nor "url"');
  }

  const document: Record<string, unknown> = {};
  for (const key of Object.keys(parsed)) {
    if (key === 'bounties') {
      document.bounties = normaliseBounties(parsed.bounties);
    } else if (key === 'url') {
      document.url = normaliseUrl(parsed.url);
    } else {
      document[key] = parsed[key];
    }
  }
  return document;
}

/**
 * Write the bytes to the destination atomically. A fixed temporary name keeps the
 * program free of clocks and randomness; the rename replaces any previous copy.
 * On platforms where renaming over an existing file fails, fall back to a direct
 * write so a rerun still succeeds.
 */
function writeAtomically(outputDirectory: string, contents: string): string {
  mkdirSync(outputDirectory, { recursive: true });
  const destination = join(outputDirectory, 'BOUNTY.json');
  const temporary = join(dirname(destination), '.BOUNTY.json.tmp');
  try {
    writeFileSync(temporary, contents, { encoding: 'utf8', mode: 0o644 });
    renameSync(temporary, destination);
  } catch {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // Cleanup is best effort; the direct write below is what matters.
    }
    writeFileSync(destination, contents, { encoding: 'utf8', mode: 0o644 });
  }
  return destination;
}

/** Read the copy back and confirm it is byte-for-byte what was intended. */
function verifyOutput(destination: string, expected: string): void {
  let actual: string;
  try {
    actual = readFileSync(destination, 'utf8');
  } catch (err) {
    throw new EntryError(`BOUNTY.json could not be read back from ${destination}: ${(err as Error).message}`);
  }
  if (actual !== expected) {
    throw new EntryError(`BOUNTY.json written to ${destination} does not match what was prepared`);
  }
}

function main(): void {
  const botDirectory = findBotDirectory();
  const outputDirectory = findOutputDirectory();
  const document = normaliseDocument(readBountyText(botDirectory));
  // Compact serialisation with a trailing newline: stable across Node versions,
  // independent of the input's whitespace, and the same on every run.
  const contents = `${JSON.stringify(document)}\n`;
  const destination = writeAtomically(outputDirectory, contents);
  verifyOutput(destination, contents);
}

try {
  main();
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`main.ts: ${message}`);
  process.exit(1);
}
