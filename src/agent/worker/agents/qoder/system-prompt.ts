import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import type { z } from 'zod';
import type { runRequest } from '../../model.js';

const promptDirectory = fileURLToPath(new URL('../../../../../src/agent/worker/agents/qoder/', import.meta.url));

export function buildQoderSystemPrompt(request: z.infer<typeof runRequest>, directory = promptDirectory): string {
  const read = (name: string) => {
    const text = readFileSync(join(directory, `${name}.md`), 'utf8').trim();
    if (!text || Buffer.byteLength(text, 'utf8') > 32_768) throw new Error(`Qoder ${name} prompt is empty or too large`);
    if (name === 'system-prompt' && !text.includes('{{mandate}}') ||
        name === 'review' && !text.includes('{{baseSha}}'))
      throw new Error(`Qoder ${name} prompt is missing a required placeholder`);
    // 临时关闭自定义 Skill：不再注入 stage 级 SKILL.md 内容。
    const values = { mandate: JSON.stringify(request.mandate), baseSha: request.workspace.baseSha };
    return text.replace(/\{\{(mandate|baseSha)\}\}/g, (_, key: keyof typeof values) => values[key]);
  };
  return [read('system-prompt'),
    ...(request.stage === 'investigate' ? [read('investigate')] : []),
    ...(request.stage === 'develop' ? [read('develop')] : []),
    ...(request.stage === 'functional_verify' ? [read('functional-verify')] : []),
    ...(request.stage === 'review' ? [read('review')] : []),
    ...(request.selectedSkills?.length ? [
      `The human explicitly selected these Qoder Skills: ${JSON.stringify(request.selectedSkills)}. Before investigating, invoke the native Skill tool for each named skill. This explicit selection overrides the earlier prohibition on external skills. Use only the provisioned read-only MCP tools; do not invoke shell commands, modify data, or publish. For iwork-api, use iwork_read.fetch_logs or iwork_read.fetch_defects instead of running its scripts directly. For CloudBOM, use the cloudbom_db tools as instructed by the skill. If a required tool cannot be loaded, report the missing capability and do not claim it ran.`
    ] : []),
    ...(request.outputProtocol === 1 || request.stage === 'develop' ? [read('worker-output')] : [])].join('\n');
}
