// idb-keyval 桥接：把全局 UMD 包导出成 ES Module 接口
// UMD 全局变量通常是 idbKeyval；兼容旧写法 idbKeyVal
const FALLBACK_STORES_KEY = '__costdb_fallback_atomic_stores';
const fallbackStores = () => JSON.parse(localStorage.getItem(FALLBACK_STORES_KEY) || '{}');
const fallbackIdb = {
  async get(key) {
    const stores = fallbackStores();
    return Object.hasOwn(stores, key) ? stores[key] : JSON.parse(localStorage.getItem(key) || 'null');
  },
  async set(key, value) {
    const stores = fallbackStores();
    if (Object.hasOwn(stores, key)) localStorage.setItem(FALLBACK_STORES_KEY, JSON.stringify({ ...stores, [key]: value }));
    else localStorage.setItem(key, JSON.stringify(value));
  },
  compareAndSetMany(entries, expected) {
    const stores = fallbackStores();
    for (const [key, before] of expected) {
      const current = Object.hasOwn(stores, key) ? stores[key] : JSON.parse(localStorage.getItem(key) || 'null');
      if (!sameRecords(current, before)) throw changedError();
    }
    // One localStorage write also preserves atomicity when the vendor is unavailable.
    localStorage.setItem(FALLBACK_STORES_KEY, JSON.stringify({ ...stores, ...Object.fromEntries(entries) }));
  },
};

function currentIdb() {
  if (typeof window !== 'undefined') return window.idbKeyval || window.idbKeyVal || fallbackIdb;
  return fallbackIdb;
}

const changedError = () => Object.assign(new Error('资料已被其他操作修改，请重新核对'), { code: 'IMPORT_STORE_CHANGED' });
const sameRecords = (a, b) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
let transactionStore;

// The vendor's default database also serves every ordinary repository operation.
async function compareAndSetMany(entries, expected) {
  const adapter = currentIdb();
  if (adapter.compareAndSetMany) return adapter.compareAndSetMany(entries, expected);
  if (adapter.createStore) {
    transactionStore ||= adapter.createStore('keyval-store', 'keyval');
    return transactionStore('readwrite', store => new Promise((resolve, reject) => {
      const tx = store.transaction;
      let failure;
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(failure || tx.error || new Error('数据库事务未完成'));
      let remaining = expected.length;
      const write = () => {
        try { for (const [key, value] of entries) store.put(value, key); }
        catch (error) { failure = error; tx.abort(); }
      };
      if (!remaining) write();
      for (const [key, before] of expected) {
        const request = store.get(key);
        request.onsuccess = () => {
          if (failure) return;
          if (!sameRecords(request.result, before)) { failure = changedError(); tx.abort(); return; }
          if (--remaining === 0) write();
        };
      }
    }));
  }
  // Adapters with only get/set can compensate failed writes.
  for (const [key, before] of expected) if (!sameRecords(await adapter.get(key), before)) throw changedError();
  if (adapter.setMany) return adapter.setMany(entries);
  const originals = [];
  try {
    for (const [key, value] of entries) {
      originals.push([key, await adapter.get(key)]);
      await adapter.set(key, value);
    }
  } catch (cause) {
    let uncertain = false;
    for (const [key, previous] of originals.reverse()) {
      try {
        if (!sameRecords(await adapter.get(key), previous)) await adapter.set(key, previous ?? []);
      } catch { uncertain = true; }
    }
    throw Object.assign(new Error(uncertain ? '写入中断，部分数据待核对' : '写入中断，已恢复原数据', { cause }),
      { code: uncertain ? 'IMPORT_PARTIAL_RECOVERY' : 'IMPORT_ROLLED_BACK' });
  }
}

const idb = {
  compareAndSetMany,
  get: (...args) => currentIdb().get(...args),
  set: (...args) => currentIdb().set(...args),
  del: (...args) => currentIdb().del?.(...args),
};

export { idb };
