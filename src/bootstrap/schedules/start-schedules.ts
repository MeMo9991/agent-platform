import { createEventIngress } from '../../event/ingress.js';
import type { AttachmentReader } from '../../event/model.js';
import { SqliteStore } from '../../storage/sqlite/store.js';
import type { PlatformConfig } from '../../configuration/config.js';
import { readConfigDocuments, validateConfiguredDocuments, type LegacyConfigPaths } from '../../configuration/documents.js';
import { requireSourceAdapter, sourceAdapters, type SourceAdapter } from '../source-adapters.js';
import { startSchedules } from './scheduler.js';
import type { ScheduleConfig, TaskHandler } from '../../configuration/schedules.js';

export function withScheduledSources(platform: PlatformConfig, schedule: ScheduleConfig,
  adapters: Readonly<Record<string, SourceAdapter>> = sourceAdapters): PlatformConfig {
  validateConfiguredDocuments(platform, schedule);
  return { ...platform, sources: [...platform.sources, ...schedule.tasks.map(task => {
    const kind = Object.keys(adapters).find(kind => adapters[kind]!.scheduleKind === task.kind);
    if (!kind) throw new Error(`Unknown schedule kind ${task.kind}`);
    return { id: task.id, kind, configRef: task.id, enabled: task.enabled, projectKey: task.projectKey,
      ...(task.kind === 'devops-defect-poll' ? { devops: {
        businessProjectId: task.businessProjectId, pageSize: task.pageSize } } : {}) };
  })] };
}

export function startConfiguredSchedules(paths: LegacyConfigPaths & { database: string },
  authorizationHeaders: () => Promise<HeadersInit>, onError: (taskId: string, error: unknown) => void,
  request: typeof fetch = fetch): { store: SqliteStore; platform: PlatformConfig; stop: () => Promise<void> } {
  const { platform, schedules } = readConfigDocuments(paths);
  const runtime = createScheduledRuntime(paths.database, platform, schedules, authorizationHeaders, onError, request);
  try { runtime.start(); return runtime; }
  catch (error) { void runtime.stop(); throw error; }
}

export function createScheduledRuntime(database: string, configured: PlatformConfig, schedule: ScheduleConfig,
  authorizationHeaders: () => Promise<HeadersInit>, onError: (taskId: string, error: unknown) => void,
  request: typeof fetch = fetch, adapters: Readonly<Record<string, SourceAdapter>> = sourceAdapters) {
  const platform = withScheduledSources(configured, schedule, adapters);
  const metadata: Record<string, readonly string[]> = Object.fromEntries(platform.sources.map(source =>
    [source.id, requireSourceAdapter(adapters, source.kind).metadataFields]));
  const sourceRepoKeys = Object.fromEntries(platform.sources.filter(source => source.projectKey)
    .map(source => [source.id, platform.projectGroups.find(group => group.projectKey === source.projectKey)!.repoKeys]));
  const attachmentReaders: Record<string, AttachmentReader> = Object.fromEntries(platform.sources.flatMap(source => {
    // Readers are lazy: stopped scans keep historical attachments readable without loading credentials at startup.
    const create = requireSourceAdapter(adapters, source.kind).attachmentReader;
    if (!create) return [];
    let reader: AttachmentReader | undefined;
    return [[source.id, { open(sourceId, ref) {
      reader ??= create(source.id, authorizationHeaders, request);
      return reader.open(sourceId, ref);
    } } satisfies AttachmentReader]];
  }));
  for (const repo of platform.repositories) metadata[`manual:${repo.repoKey}`] = ['contentDigest'];
  const store = new SqliteStore(database, metadata);
  try {
    store.transaction(() => {
      for (const source of platform.sources) store.registerSource(source.id, source.kind, source.configRef, source.enabled);
      for (const repo of platform.repositories) store.registerSource(`manual:${repo.repoKey}`, 'manual', repo.repoKey, true);
    });
    const ingress = createEventIngress(store, metadata);
    let stopTimers: (() => Promise<void>) | undefined;
    let stopped = false;
    let closed = false;
    let stopping: Promise<void> | undefined;
    const stopScanning = () => {
      stopped = true;
      return stopping ??= stopTimers?.() ?? Promise.resolve();
    };
    const closeStore = () => { if (!closed) { closed = true; store.close(); } };
    return { store, platform, ingress, sourceRepoKeys, attachmentReaders,
      start() {
        if (stopTimers || stopped) throw new Error('Scheduled runtime already started or stopped');
        const handlers: Record<string, TaskHandler> = {};
        for (const task of schedule.tasks.filter(task => task.enabled)) {
          if (handlers[task.kind]) continue;
          const source = platform.sources.find(source => source.id === task.id)!;
          const create = requireSourceAdapter(adapters, source.kind).createHandler;
          if (!create) throw new Error(`Source ${source.id} cannot be scheduled`);
          handlers[task.kind] = create(platform, ingress, authorizationHeaders,
            (repoKey, changeId) => store.hasOpenedChange(repoKey, changeId), request);
        }
        stopTimers = startSchedules(schedule, handlers, onError);
      },
      stopScanning,
      closeStore,
      async stop() { try { await stopScanning(); } finally { closeStore(); } },
    };

  } catch (error) { store.close(); throw error; }
}
