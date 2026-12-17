import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256, writeJson } from '../src/shared/run-files';

/** Writes the integrity hashes into the manifest, as the harness does when it closes a run. */
export function sealRun(dir: string): void {
  const manifest = JSON.parse(readFileSync(join(dir, 'run-manifest.json'), 'utf8'));
  manifest.integrity = {
    evidence_index_sha256: sha256(readFileSync(join(dir, 'evidence-index.json'))),
    action_log_sha256: sha256(readFileSync(join(dir, 'action-log.jsonl'))),
  };
  writeJson(join(dir, 'run-manifest.json'), manifest);
}
