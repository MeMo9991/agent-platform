import { isAbsolute } from 'node:path';
import { z } from 'zod';
import type { CheckCommand, VerifyConfig } from '../../repository-ci/model.js';
import { id } from '../../shared/model.js';

export const groupVerification = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('maven'), enabled: z.boolean().default(true),
    buildFile: id.refine(file => !isAbsolute(file) && !file.includes('\\') && file.split('/').every(
      segment => segment !== '' && segment !== '.' && segment !== '..'),
    'Maven buildFile must be a relative path inside its workspace').default('pom.xml'),
    testJvmArgs: z.array(id).optional() }),
  z.strictObject({ type: z.literal('npm'), enabled: z.boolean().default(true) }),
]);
export type GroupVerification = z.infer<typeof groupVerification>;
export type MavenVerification = Omit<Extract<GroupVerification, { type: 'maven' }>, 'enabled'>;

export interface GroupVerifier {
  buildFile?: string;
  moduleSelection?: 'changed-maven';
  checks: readonly CheckCommand[];
  verify: VerifyConfig;
}

