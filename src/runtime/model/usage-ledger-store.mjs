// Model Usage Ledger 的宿主文件持久化（POC-12.1）。
// 每个 Run 一个 JSON；原子写；不含 Prompt/响应/凭据，只含预算计数与 requestId/attempts。
import fs from 'node:fs';
import path from 'node:path';

export function createFileLedgerStore({ dir }) {
  if (!dir) throw new Error('ledger store 需要 dir');
  fs.mkdirSync(dir, { recursive: true });
  function fileOf(runId) { return path.join(dir, `${String(runId).replace(/[^A-Za-z0-9_-]/g, '_')}.json`); }
  return Object.freeze({
    load(runId) {
      try {
        const file = fileOf(runId);
        if (!fs.existsSync(file)) return null;
        return JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch { return null; }
    },
    save(runId, snapshot) {
      const file = fileOf(runId);
      const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify(snapshot));
      fs.renameSync(tmp, file);
    },
    dir,
  });
}
