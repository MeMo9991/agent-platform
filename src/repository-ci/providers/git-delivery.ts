import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { DeliveryGit } from '../../authorization/stage5-open-change.js';
import { credential, httpsOrigin } from './http.js';
import { codeHostPushUsername } from './index.js';

const git = promisify(execFile);

export const gitDelivery: DeliveryGit = {
  async readDiff(cwd, baseSha, sourceSha) {
    const changed = (await git('git', ['diff', '--name-only', '-z', baseSha, sourceSha],
      { cwd, maxBuffer: 1024 * 1024 })).stdout.split('\0').filter(Boolean);
    const diff = (await git('git', ['diff', '--binary', '--no-ext-diff', baseSha, sourceSha],
      { cwd, maxBuffer: 10 * 1024 * 1024 })).stdout;
    return { changed, diff };
  },
  async pushBranch(repo, cwd, sourceSha, branch) {
    const username = codeHostPushUsername(repo.provider);
    httpsOrigin(repo);
    const directory = await mkdtemp(join(tmpdir(), 'agent-platform-push-'));
    const askpass = join(directory, 'askpass');
    try {
      await writeFile(askpass, '#!/bin/sh\ncase "$1" in *Username*) printf "%s\\n" "$AGENT_PLATFORM_PUSH_USER";; *Password*) printf "%s\\n" "$AGENT_PLATFORM_PUSH_TOKEN";; *) exit 1;; esac\n',
        { mode: 0o700, flag: 'wx' });
      await git('git', ['-c', 'credential.helper=', 'push', '--porcelain',
        `--force-with-lease=refs/heads/${branch}:`,
        `${repo.hostUrl}/${repo.projectRef}.git`, `${sourceSha}:refs/heads/${branch}`],
      { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: askpass,
        AGENT_PLATFORM_PUSH_USER: username,
        AGENT_PLATFORM_PUSH_TOKEN: credential(repo) }, maxBuffer: 1024 * 1024 });
    } finally { await rm(directory, { recursive: true, force: true }); }
  },
};
