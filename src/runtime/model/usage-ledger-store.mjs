// Model Usage Ledger 的宿主文件持久化（POC-12.2）。
// 区分 missing / ok / corrupt；损坏文件绝不静默当成空 Ledger。
import fs from 'node:fs';
import path from 'node:path';

export class LedgerStoreError extends Error {
  constructor(code, message, cause = null) {
    super(message); this.name = 'LedgerStoreError'; this.code = code; this.cause = cause;
  }
}

export function createFileLedgerStore({ dir }) {
  if (!dir) throw new Error('ledger store 需要 dir');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  function fileOf(runId) { return path.join(dir, `${String(runId).replace(/[^A-Za-z0-9_-]/g, '_')}.json`); }
  return Object.freeze({
    load(runId) {
      const file = fileOf(runId);
      if (!fs.existsSync(file)) return { status: 'missing', snapshot: null };
      let text;
      try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
        throw new LedgerStoreError('LEDGER_READ_FAILED', `无法读取 Ledger：${error?.message ?? error}`, error);
      }
      let snapshot;
      try { snapshot = JSON.parse(text); } catch (error) {
        throw new LedgerStoreError('LEDGER_CORRUPT', `Ledger 文件损坏：${error?.message ?? error}`, error);
      }
      if (!snapshot || (snapshot.version !== 1 && snapshot.version !== 2)
        || !Array.isArray(snapshot.reservations) || !Array.isArray(snapshot.attempts)) {
        throw new LedgerStoreError('LEDGER_CORRUPT', 'Ledger 结构非法');
      }
      if (snapshot.version === 2 && snapshot.settlements !== undefined && !Array.isArray(snapshot.settlements)) {
        throw new LedgerStoreError('LEDGER_CORRUPT', 'Ledger 结算证据结构非法');
      }
      return { status: 'ok', snapshot };
    },
    save(runId, snapshot) {
      const file = fileOf(runId);
      const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      try {
        const fd = fs.openSync(tmp, 'w', 0o600);
        try {
          fs.writeFileSync(fd, JSON.stringify(snapshot));
          try { fs.fsyncSync(fd); } catch { /* Windows/某些 FS 不支持 fsync；rename 仍原子 */ }
        } finally { fs.closeSync(fd); }
        fs.renameSync(tmp, file);
      } catch (error) {
        try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
        throw new LedgerStoreError('LEDGER_WRITE_FAILED', `无法写入 Ledger：${error?.message ?? error}`, error);
      }
    },
    dir,
  });
}
