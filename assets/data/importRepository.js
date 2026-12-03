// Isolated working copies let the same domain operations produce a preview and an atomic commit.
import { uid } from '../utils/dom.js?v=6.15';
import { STORES } from './repository.js?v=6.15';
import { getDataProfile, storageGet, commitImportStores, syncChangedStores } from './storage.js?v=6.15';
import { createSerializedKeyCoordinator } from '../utils/requestCoordinator.js?v=6.15';

const collections = {
  boqRepo: STORES.project_boq, projectRepo: STORES.projects, quotaRepo: STORES.quota_items,
  versionRepo: STORES.boq_versions,
  projectBoqQuotaRelationRepo: STORES.project_boq_quota_relations, dataCandidateRepo: STORES.data_candidates,
  boqLibraryRepo: STORES.boq_library_items, boqLibraryQuotaRelationRepo: STORES.boq_library_quota_relations,
  resourceRepo: STORES.resource_items, resourcePriceRepo: STORES.resource_prices, quotaResourceUsageRepo: STORES.quota_resource_usages,
  dataFactRepo: STORES.data_facts, dataQualityReportRepo: STORES.data_quality_reports, dataJobRepo: STORES.data_jobs,
  projectLifecycleEventRepo: STORES.project_lifecycle_events, indicatorRepo: STORES.indicators,
};
const queue = createSerializedKeyCoordinator();

export function newImportBatchId() {
  return `batch-${globalThis.crypto?.randomUUID?.() || Date.now().toString(36) + '-' + uid()}`;
}

export function withImportLock(profile, operation) {
  const key = `costdb-import:${profile}`;
  return globalThis.navigator?.locks?.request ? navigator.locks.request(key, operation) : queue.run(key, operation);
}

export function importWorkspace(profile) {
  const before = {}, changes = {}, reads = new Map(), repos = {};
  for (const [name, store] of Object.entries(collections)) {
    const repo = {
      async all() {
        if (Object.hasOwn(changes, store)) return changes[store];
        if (!reads.has(store)) reads.set(store, storageGet(store, profile).then(rows => {
          before[store] = rows || [];
          return structuredClone(before[store]);
        }));
        return reads.get(store);
      },
      async replaceAll(rows) { await repo.all(); changes[store] = rows; },
      async byProject(id) { return (await repo.all()).filter(row => row.projectId === id); },
      async findById(id) { return (await repo.all()).find(row => row.id === id); },
      async update(id, patch) { await repo.replaceAll((await repo.all()).map(row => row.id === id ? { ...row, ...patch } : row)); },
      async upsert(item) {
        const rows = [...await repo.all()];
        const index = rows.findIndex(row => row.id === item.id);
        if (index === -1) rows.push(item);
        else rows[index] = item;
        await repo.replaceAll(rows);
      },
    };
    repos[name] = repo;
  }
  return { repos, changes, before };
}

export async function listImportBatches(profile = getDataProfile()) {
  return (await storageGet(STORES.import_batches, profile)) || [];
}

// Manual edits use the same optimistic IndexedDB transaction as confirmed imports.
export async function transactRecords(edit) {
  const profile = getDataProfile();
  return withImportLock(profile, async () => {
    for (let attempt = 0; ; attempt++) {
      const { repos, changes, before } = importWorkspace(profile);
      const result = await edit(repos);
      if (!Object.keys(changes).length) return result;
      if (profile !== getDataProfile()) throw new Error('资料库已切换，请重新打开记录');
      try {
        await commitImportStores(changes, before, profile);
      } catch (error) {
        if (error.code === 'IMPORT_STORE_CHANGED' && attempt < 3) continue;
        throw error;
      }
      await syncChangedStores(Object.keys(changes), profile);
      return result;
    }
  });
}

export function saveBatch(batch, previous, workspace = { changes: {}, before: {} }) {
  const receipts = [batch, ...previous.filter(item => item.id !== batch.id)];
  return commitImportStores({ ...workspace.changes, import_batches: receipts }, { ...workspace.before, import_batches: previous }, batch.profile);
}
