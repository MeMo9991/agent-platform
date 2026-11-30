import { appendFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AuditSink } from '../../authorization/policy/evaluate.js';

export function createPolicyAuditSink(root: string): AuditSink {
  return entry => {
    try {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      appendFileSync(resolve(root, 'policy-decisions.jsonl'), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch { /* 审计失败不能影响门禁判定 */ }
  };
}
