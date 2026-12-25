import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { DeliveryGit } from '../../authorization/stage5-open-change.js';
import { credential, httpsOrigin } from './http.js';
import { codeHostPushUsername } from './index.js';

const git = promisify(execFile);

async function authenticatedGit(repo: Parameters<DeliveryGit['pushBranch']>[0], cwd: string, args: string[]) {
  const username = codeHostPushUsername(repo.provider);
  httpsOrigin(repo);
  const directory = await mkdtemp(join(tmpdir(), 'agent-platform-git-'));
  const askpass = join(directory, 'askpass');
  try {
    await writeFile(askpass, '#!/bin/sh\ncase "$1" in *Username*) printf "%s\\n" "$AGENT_PLATFORM_PUSH_USER";; *Password*) printf "%s\\n" "$AGENT_PLATFORM_PUSH_TOKEN";; *) exit 1;; esac\n',
      { mode: 0o700, flag: 'wx' });
    return await git('git', ['-c', 'credential.helper=', '-c', 'core.hooksPath=/dev/null', ...args],
      { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: askpass,
        AGENT_PLATFORM_PUSH_USER: username, AGENT_PLATFORM_PUSH_TOKEN: credential(repo) }, maxBuffer: 1024 * 1024 });
  } finally { await rm(directory, { recursive: true, force: true }); }
}

export async function verifyTargetAncestry(cwd: string, baseSha: string, sourceSha: string, targetSha: string): Promise<void> {
  const bases = (await git('git', ['merge-base', '--all', sourceSha, targetSha], { cwd })).stdout.trim().split('\n');
  if (bases.length !== 1 || bases[0] !== baseSha)
    throw new Error('PR/MR merge base differs from the reviewed base; recreate the Task on the remote target before delivery');
}

export const gitDelivery: DeliveryGit = {
  async fetchTarget(repo, cwd) {
    const ref = `refs/heads/${repo.targetBranch}`;
    await git('git', ['check-ref-format', ref], { cwd });
    await authenticatedGit(repo, cwd, ['fetch', '--no-tags', '--no-write-fetch-head',
      `${repo.hostUrl}/${repo.projectRef}.git`, `+${ref}:refs/agent-platform/target`]);
    return (await git('git', ['rev-parse', '--verify', 'refs/agent-platform/target^{commit}'], { cwd })).stdout.trim();
  },
  async verifyTargetDiff(repo, cwd, baseSha, sourceSha, targetSha) {
    if (await this.fetchTarget(repo, cwd) !== targetSha)
      throw new Error('Target branch changed while checking the PR/MR diff');
    await verifyTargetAncestry(cwd, baseSha, sourceSha, targetSha);
  },
  async readDiff(cwd, baseSha, sourceSha) {
    const changed = (await git('git', ['diff', '--name-only', '-z', baseSha, sourceSha],
      { cwd, maxBuffer: 1024 * 1024 })).stdout.split('\0').filter(Boolean);
    const diff = (await git('git', ['diff', '--binary', '--no-ext-diff', baseSha, sourceSha],
      { cwd, maxBuffer: 10 * 1024 * 1024 })).stdout;
    return { changed, diff };
  },
  async pushBranch(repo, cwd, sourceSha, branch, previousSha) {
    if (previousSha) await git('git', ['merge-base', '--is-ancestor', previousSha, sourceSha], { cwd });
    await authenticatedGit(repo, cwd, ['push', '--porcelain',
      `--force-with-lease=refs/heads/${branch}:${previousSha ?? ''}`,
      `${repo.hostUrl}/${repo.projectRef}.git`, `${sourceSha}:refs/heads/${branch}`]);
  },
};
