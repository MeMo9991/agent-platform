import type { GroupVerifier } from '../verification.js';

export function npmVerifier(): GroupVerifier {
  return {
    checks: [{ command: 'npm', args: ['run', 'verify'], timeoutMs: 600000 }],
    verify: { mode: 'platform', workspace: 'copy',
      prepare: [{ command: 'npm', args: ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], timeoutMs: 300000 }],
      env: { npm_config_cache: '${CACHE}/npm' }, cacheKeyFiles: ['package-lock.json', 'package.json'] },
  };
}
