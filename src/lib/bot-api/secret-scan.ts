const LIVE_KEY_RE = /rsb_live_[A-Za-z0-9_-]{8}_[A-Za-z0-9_-]{20,}/g;

export interface SecretFinding {
  line: number;
}

/**
 * Scan text content for accidentally committed live RS Portal API tokens.
 * Returns only line numbers (never secret values) so findings are safe to log.
 */
export function findLiveApiSecrets(content: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const lines = content.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    LIVE_KEY_RE.lastIndex = 0;
    if (LIVE_KEY_RE.test(lines[idx])) {
      findings.push({ line: idx + 1 });
    }
  }
  return findings;
}
