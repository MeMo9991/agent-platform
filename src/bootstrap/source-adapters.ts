import type { AttachmentReader, EventIngress } from '../event/model.js';
import { defectMetadataFields } from '../event/sources/devops/defects.js';
import { createDevopsAttachmentReader } from '../event/sources/devops/attachment.js';
import { githubPrMetadataFields } from '../event/sources/github/pulls.js';
import type { PlatformConfig } from '../configuration/config.js';
import type { TaskHandler } from '../configuration/schedules.js';
import { createDevopsDefectTask } from './schedules/devops-task.js';
import { createGithubPrTask } from './schedules/github-pr-task.js';

export interface SourceAdapter {
  metadataFields: readonly string[];
  scheduleKind?: string;
  createHandler?(platform: PlatformConfig, ingress: EventIngress,
    authorizationHeaders: () => Promise<HeadersInit>, hasOpenedChange: (repoKey: string, changeId: string) => boolean,
    request: typeof fetch): TaskHandler;
  attachmentReader?(sourceId: string, authorizationHeaders: () => Promise<HeadersInit>, request: typeof fetch): AttachmentReader;
}

export const sourceAdapters: Readonly<Record<string, SourceAdapter>> = {
  'devops-defect': { metadataFields: defectMetadataFields, scheduleKind: 'devops-defect-poll',
    createHandler: (platform, ingress, authorizationHeaders, _hasOpenedChange, request) =>
      createDevopsDefectTask(platform, ingress, authorizationHeaders, request),
    attachmentReader: createDevopsAttachmentReader },
  'github-pr': { metadataFields: githubPrMetadataFields, scheduleKind: 'github-pr-poll',
    createHandler: (platform, ingress, _authorizationHeaders, hasOpenedChange, request) =>
      createGithubPrTask(platform, ingress, hasOpenedChange, request) },
};

export function requireSourceAdapter(adapters: Readonly<Record<string, SourceAdapter>>, kind: string): SourceAdapter {
  if (!Object.hasOwn(adapters, kind)) throw new Error(`Unknown source kind ${kind}`);
  return adapters[kind]!;
}
