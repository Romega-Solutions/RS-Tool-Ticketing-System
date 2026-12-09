#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const LIVE_KEY_RE = /rsb_live_[A-Za-z0-9_-]{8}_[A-Za-z0-9_-]{20,}/;

function listTrackedFiles() {
  const raw = execFileSync('git', ['ls-files', '-z'], { encoding: 'buffer' });
  return raw.toString('utf8').split('\0').filter(Boolean);
}

function main() {
  const files = listTrackedFiles();
  const hits = [];

  for (const file of files) {
    let buf;
    try {
      buf = readFileSync(file);
    } catch {
      continue;
    }
    // Skip binary files containing NUL bytes.
    if (buf.includes(0)) continue;

    const lines = buf.toString('utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (LIVE_KEY_RE.test(lines[i])) {
        hits.push(`${file}:${i + 1}`);
      }
    }
  }

  if (hits.length > 0) {
    console.error('Potential live RS Portal API key detected in tracked files:');
    for (const loc of hits) {
      console.error(`  - ${loc}`);
    }
    process.exit(1);
  }

  console.log(`Secret scan passed (${files.length} tracked files checked).`);
}

main();
