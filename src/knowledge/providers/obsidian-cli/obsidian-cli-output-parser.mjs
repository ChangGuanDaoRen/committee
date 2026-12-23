// Obsidian CLI 输出解析层（POC-10）。
//
// 实测事实（本机 Obsidian CLI 1.16.2）：
// - `search format=json`     → `["欢迎.md"]`（JSON 数组）
// - `properties format=json` → `[{"name":"aliases","type":"aliases","count":0},...]`
// - 空结果时**即使要求 format=json 也返回纯文本**：
//     `No tags found.` / `No backlinks found.` / `No headings found.` / `No matches found.`
//   这不是合法 JSON，必须显式识别成「空结果」，而不是抛解析错误。
// - `file` / `vault` / `vaults verbose` 无 format 参数，输出 TSV。
// - `links` 输出纯文本，未解析链接带 `(unresolved)` 后缀。
// - `read` 输出原始正文。
//
// 设计原则：
// 1. 不猜测。解析不出来就标 parse_confidence 低，并保留原始输出。
// 2. 不伪造字段。缺字段就是缺，不填默认值冒充事实。
// 3. 低置信度结果**不得**被当作正式知识事实使用（由上层判断）。

import { cliError, OBSIDIAN_CLI_ERROR } from './obsidian-cli-errors.mjs';

/** 解析置信度。 */
export const PARSE_CONFIDENCE = Object.freeze({
  STRUCTURED: 'structured',   // 原生 JSON，字段可信
  TABULAR: 'tabular',         // TSV/CSV，列结构明确
  TEXTUAL: 'textual',         // 纯文本，只能当行列表
  RAW: 'raw',                 // 无法结构化，只保留原文
});

/** 空结果文本模式（实测）。 */
const EMPTY_PATTERNS = [
  /^No [a-z ]+ found\.?$/i,
  /^No matches? found\.?$/i,
  /^0 files?$/i,
];

/** 判断一段输出是否代表「空结果」。 */
export function isEmptyResult(text) {
  const trimmed = String(text ?? '').trim();
  if (trimmed === '') return true;
  return EMPTY_PATTERNS.some((re) => re.test(trimmed));
}

/** 安全 JSON 解析：失败返回 null，不抛。 */
function tryJson(text) {
  const trimmed = String(text ?? '').trim();
  if (trimmed === '' || isEmptyResult(trimmed)) return { ok: false, empty: true };
  // 只接受以 JSON 容器起始的输出，避免把偶然含 { 的文本当 JSON
  if (!/^[[{]/.test(trimmed)) return { ok: false, empty: false };
  try {
    return { ok: true, empty: false, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false, empty: false };
  }
}

/** 按分隔符解析表格（TSV/CSV）。 */
function parseTabular(text, delimiter) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n').filter((l) => l.trim() !== '');
  if (lines.length === 0) return { header: null, rows: [] };
  const cells = lines.map((l) => l.split(delimiter));
  const width = Math.max(...cells.map((c) => c.length));
  const header = null;
  const rows = cells.map((c) => {
    while (c.length < width) c.push('');
    return c;
  });
  return { header, rows };
}

/**
 * 解析命令输出。
 *
 * @returns {{ data, parseConfidence, empty, raw, warning }}
 */
export function parseCliOutput({ command, stdout, format = null, expect = 'auto' } = {}) {
  const raw = String(stdout ?? '');
  if (isEmptyResult(raw)) {
    return {
      data: [], parseConfidence: PARSE_CONFIDENCE.STRUCTURED, empty: true, raw, warning: null,
    };
  }

  const mode = expect !== 'auto' ? expect : (format ?? 'auto');

  // 1) JSON
  if (mode === 'json' || mode === 'auto') {
    const json = tryJson(raw);
    if (json.ok) {
      // 空数组 = 空结果。真实 CLI 无结果时返回 `No X found.`，
      // 但合成 CLI 或未来版本可能返回 `[]`，两者语义必须一致。
      const isEmptyArray = Array.isArray(json.value) && json.value.length === 0;
      return {
        data: json.value,
        parseConfidence: PARSE_CONFIDENCE.STRUCTURED,
        empty: isEmptyArray,
        raw,
        warning: null,
      };
    }
    if (mode === 'json' && !json.empty) {
      return {
        data: raw.trim().split('\n'),
        parseConfidence: PARSE_CONFIDENCE.RAW,
        empty: false,
        raw,
        warning: `命令 ${command} 要求 format=json 但输出不是合法 JSON`,
      };
    }
  }

  // 2) TSV / CSV
  if (mode === 'tsv' || mode === 'csv') {
    const { rows } = parseTabular(raw, mode === 'tsv' ? '\t' : ',');
    return {
      data: rows, parseConfidence: PARSE_CONFIDENCE.TABULAR, empty: rows.length === 0, raw, warning: null,
    };
  }

  // 3) auto 下的启发式：含制表符且多行 → 按 TSV
  if (mode === 'auto' && raw.includes('\t')) {
    const { rows } = parseTabular(raw, '\t');
    return {
      data: rows, parseConfidence: PARSE_CONFIDENCE.TABULAR, empty: false, raw, warning: null,
    };
  }

  // 4) 纯文本 / Markdown：按行返回
  if (mode === 'text' || mode === 'md' || mode === 'markdown' || mode === 'auto') {
    return {
      data: raw.replace(/\r\n/g, '\n').split('\n'),
      parseConfidence: PARSE_CONFIDENCE.TEXTUAL,
      empty: false,
      raw,
      warning: null,
    };
  }

  throw cliError(OBSIDIAN_CLI_ERROR.PARSE_FAILED, `不支持的解析模式：${mode}`, { command, mode });
}

/** 解析键值型 TSV（`file` / `vault` / `vaults verbose`）。 */
export function parseKeyValueTsv(stdout) {
  const out = {};
  const lines = String(stdout ?? '').replace(/\r\n/g, '\n').split('\n');
  for (const line of lines) {
    if (line.trim() === '') continue;
    const idx = line.indexOf('\t');
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (key !== '') out[key] = value;
  }
  return out;
}

/** 解析 `links` 的纯文本输出。 */
export function parseLinksText(stdout) {
  const lines = String(stdout ?? '').replace(/\r\n/g, '\n').split('\n')
    .map((l) => l.trim()).filter((l) => l !== '');
  if (lines.length === 1 && isEmptyResult(lines[0])) return [];
  return lines.map((line) => {
    const unresolved = /\(unresolved\)$/i.test(line);
    return {
      target: line.replace(/\s*\(unresolved\)$/i, '').trim(),
      unresolved,
    };
  });
}

/** 解析 `vaults verbose` 输出：`name\tpath`（path 为宿主机绝对路径，仅限本机诊断）。 */
export function parseVaultsVerbose(stdout) {
  const lines = String(stdout ?? '').replace(/\r\n/g, '\n').split('\n');
  const vaults = [];
  for (const line of lines) {
    if (line.trim() === '') continue;
    const idx = line.indexOf('\t');
    if (idx < 0) {
      vaults.push({ name: line.trim(), hostPath: null });
      continue;
    }
    vaults.push({ name: line.slice(0, idx).trim(), hostPath: line.slice(idx + 1).trim() });
  }
  return vaults;
}
