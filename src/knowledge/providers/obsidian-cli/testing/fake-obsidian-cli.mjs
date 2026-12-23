// 合成 Obsidian CLI（POC-10 测试与演示专用）。
//
// 为什么需要它：本机真实 Vault 属于用户数据，自动化测试绝不能写。
// 因此实现一个**行为对齐官方 CLI 输出格式**的合成实现：
//   - 同样的 argv 形态（vault=<name> 在前，命令，key=value 与裸开关）
//   - 同样的输出格式（JSON / TSV / 纯文本，空结果用 `No X found.`）
//   - 同样的失败语义（非零退出 → Runner 抛稳定错误码）
//
// 它不冒充「官方 CLI 已通过验证」：演示与测试都会明确标注这是合成实现，
// 真实 CLI 只做只读 smoke test。

import { cliError, OBSIDIAN_CLI_ERROR } from '../obsidian-cli-errors.mjs';

/** 构造一个合成 Vault。 */
export function createFakeVault({ name, files = {}, path = null } = {}) {
  if (typeof name !== 'string' || name === '') throw new Error('fake vault 需要 name');
  const map = new Map();
  for (const [p, content] of Object.entries(files)) {
    map.set(normalize(p), String(content));
  }
  return {
    name,
    hostPath: path ?? `/fake/${name}`,
    files: map,
    get size() { return [...map.values()].reduce((n, c) => n + Buffer.byteLength(c, 'utf8'), 0); },
  };
}

function normalize(p) {
  return String(p).replace(/\\/g, '/').replace(/^\/+/, '');
}

function basename(p) {
  const s = normalize(p);
  return s.includes('/') ? s.slice(s.lastIndexOf('/') + 1) : s;
}

function stripExt(p) {
  const b = basename(p);
  return b.endsWith('.md') ? b.slice(0, -3) : b;
}

function dirnameOf(p) {
  const s = normalize(p);
  return s.includes('/') ? s.slice(0, s.lastIndexOf('/')) : '';
}

function parseArgv(argv) {
  const rest = [...argv];
  let vault = null;
  if (rest.length > 0 && typeof rest[0] === 'string' && rest[0].startsWith('vault=')) {
    vault = rest.shift().slice('vault='.length);
  }
  const command = rest.shift() ?? '';
  const args = {};
  const flags = [];
  for (const token of rest) {
    if (typeof token !== 'string') continue;
    const idx = token.indexOf('=');
    if (idx > 0) args[token.slice(0, idx)] = token.slice(idx + 1);
    else flags.push(token);
  }
  return { vault, command, args, flags };
}

function linksOf(content) {
  const out = [];
  const re = /\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g;
  let m;
  while ((m = re.exec(content)) !== null) out.push(m[1].trim());
  return out;
}

function tagsOf(content) {
  const out = new Set();
  const re = /(^|\s)#([A-Za-z0-9_/-]{1,64})/g;
  let m;
  while ((m = re.exec(content)) !== null) out.add(m[2]);
  return [...out];
}

function frontmatterOf(content) {
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const out = {};
  for (const line of m[1].split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return out;
}

const HELP_TEXT = `Obsidian CLI

Usage: obsidian <command> [options]

Options:
  vault=<name>          Target a specific vault by name

Notes:
  file resolves by name (like wikilinks), path is exact (folder/note.md)

Commands:
  append                Append content to a file
    path=<path>         - File path
    content=<text>      - Content to append (required)

  backlinks             List backlinks to a file
    path=<path>         - Target file path
    format=json|tsv|csv - Output format (default: tsv)

  create                Create a new file
    path=<path>         - File path
    content=<text>      - Initial content
    overwrite           - Overwrite if file exists

  deadends              List files with no outgoing links

  delete                Delete a file

  file                  Show file info
    path=<path>         - File path

  files                 List files in the vault
    folder=<path>       - Filter by folder
    ext=<extension>     - Filter by extension
    total               - Return file count

  folder                Show folder info
    path=<path>         - Folder path (required)

  folders               List folders in the vault

  help                  Show list of all available commands

  history               List file history versions
  history:restore       Restore a file history version

  links                 List outgoing links from a file
    path=<path>         - File path

  move                  Move or rename a file

  orphans               List files with no incoming links

  outline               Show headings for the current file
    path=<path>         - File path
    format=tree|md|json - Output format (default: tree)

  prepend               Prepend content to a file
    path=<path>         - File path
    content=<text>      - Content to prepend (required)

  properties            List properties in the vault
    path=<path>         - Show properties for path
    format=yaml|json|tsv  - Output format (default: yaml)

  property:read         Read a property value from a file
    name=<name>         - Property name (required)
    path=<path>         - File path

  property:remove       Remove a property from a file
    name=<name>         - Property name (required)
    path=<path>         - File path

  property:set          Set a property on a file
    name=<name>         - Property name (required)
    value=<value>       - Property value (required)
    path=<path>         - File path

  read                  Read file contents
    path=<path>         - File path

  rename                Rename a file

  search                Search vault for text
    query=<text>        - Search query (required)
    path=<folder>       - Limit to folder
    limit=<n>           - Max files
    case                - Case sensitive
    format=text|json    - Output format (default: text)

  tasks                 List tasks in the vault
    path=<path>         - Filter by file path
    format=json|tsv|csv - Output format (default: text)

  tags                  List tags in the vault
    format=json|tsv|csv - Output format (default: tsv)

  templates             List templates
  template:read         Read template content

  unresolved            List unresolved links in vault
    verbose             - Include source files
    format=json|tsv|csv - Output format (default: tsv)

  vault                 Show vault info
  vaults                List known vaults
  version               Show Obsidian version

  wordcount             Count words and characters
    path=<path>         - File path

  plugin:install        Install a community plugin
  theme:install         Install a community theme
  sync:restore          Restore a sync version
  command               Execute an Obsidian command
  dev:cdp               Run a Chrome DevTools Protocol command
`;

/**
 * 创建合成 CLI。
 *
 * @param {object} options
 * @param {object[]} [options.vaults]
 * @param {string} [options.versionText]
 * @param {object} [options.behavior] 故障注入：unavailable / appUnavailable / nonzero / timeout
 */
export function createFakeObsidianCli({
  vaults = [], versionText = '1.99.0 (installer 1.99.0)', behavior = {},
} = {}) {
  const calls = [];

  function findVault(name) {
    const matches = vaults.filter((v) => v.name === name);
    if (matches.length === 0) throw cliError(OBSIDIAN_CLI_ERROR.VAULT_UNKNOWN, `no vault: ${name}`);
    if (matches.length > 1) throw cliError(OBSIDIAN_CLI_ERROR.VAULT_AMBIGUOUS, `ambiguous vault: ${name}`);
    return matches[0];
  }

  function requireFile(vault, path) {
    const p = normalize(path ?? '');
    const content = vault.files.get(p);
    if (content === undefined) throw cliError(OBSIDIAN_CLI_ERROR.DOCUMENT_MISSING, `file not found: ${p}`);
    return { path: p, content };
  }

  function execute(argv) {
    const { vault: vaultName, command, args, flags } = parseArgv(argv);
    const has = (f) => flags.includes(f);

    if (behavior.unavailable) throw cliError(OBSIDIAN_CLI_ERROR.CLI_UNAVAILABLE, 'fake cli unavailable');
    if (behavior.nonzero && behavior.nonzeroCommand === command) {
      throw cliError(OBSIDIAN_CLI_ERROR.CLI_NONZERO_EXIT, `exit 1 on ${command}`);
    }

    if (command === 'version') return versionText;
    if (command === 'help') return HELP_TEXT;
    if (command === 'vaults') {
      if (has('verbose')) return vaults.map((v) => `${v.name}\t${v.hostPath}`).join('\n');
      return vaults.map((v) => v.name).join('\n');
    }

    if (behavior.appUnavailable) {
      throw cliError(OBSIDIAN_CLI_ERROR.APP_UNAVAILABLE, 'obsidian app not running');
    }
    if (!vaultName) throw cliError(OBSIDIAN_CLI_ERROR.VAULT_REQUIRED, 'no active vault');
    const vault = findVault(vaultName);

    switch (command) {
      case 'vault': {
        const folders = new Set();
        for (const p of vault.files.keys()) {
          let d = dirnameOf(p);
          while (d !== '') { folders.add(d); d = dirnameOf(d); }
        }
        return `name\t${vault.name}\npath\t${vault.hostPath}\nfiles\t${vault.files.size}\nfolders\t${folders.size}\nsize\t${vault.size}`;
      }
      case 'files': {
        let list = [...vault.files.keys()];
        if (args.folder) list = list.filter((p) => p.startsWith(`${normalize(args.folder)}/`));
        if (args.ext) {
          const ext = args.ext.replace(/^\./, '').toLowerCase();
          list = list.filter((p) => p.toLowerCase().endsWith(`.${ext}`));
        }
        if (has('total')) return String(list.length);
        return list.sort().join('\n');
      }
      case 'folders': {
        const dirs = new Set();
        for (const p of vault.files.keys()) {
          let d = dirnameOf(p);
          while (d !== '') { dirs.add(d); d = dirnameOf(d); }
        }
        const list = [...dirs].sort();
        if (has('total')) return String(list.length);
        return list.join('\n');
      }
      case 'folder': {
        const target = normalize(args.path ?? '');
        if (target === '') throw cliError(OBSIDIAN_CLI_ERROR.ARG_REQUIRED, 'path required');
        const files = [...vault.files.keys()].filter((p) => dirnameOf(p) === target);
        if (has('total')) return String(files.length);
        return files.sort().join('\n');
      }
      case 'file': {
        const { path: p, content } = requireFile(vault, args.path);
        return [
          `path\t${p}`,
          // 与真实 CLI 对齐：name 不含扩展名（实测 `obsidian file path=欢迎.md` → `name 欢迎`）
          `name\t${stripExt(basename(p))}`,
          `extension\t${p.includes('.') ? p.slice(p.lastIndexOf('.') + 1) : ''}`,
          `size\t${Buffer.byteLength(content, 'utf8')}`,
          'created\t1700000000000',
          'modified\t1700000000000',
        ].join('\n');
      }
      case 'read':
        return requireFile(vault, args.path).content;
      case 'search': {
        const q = String(args.query ?? '');
        if (q === '') throw cliError(OBSIDIAN_CLI_ERROR.ARG_REQUIRED, 'query required');
        const needle = has('case') ? q : q.toLowerCase();
        const limit = args.limit ? Number(args.limit) : 100;
        let hits = [...vault.files.entries()]
          .filter(([p, c]) => (args.path ? p.startsWith(`${normalize(args.path)}/`) : true)
            && (has('case') ? c.includes(needle) : c.toLowerCase().includes(needle)))
          .map(([p]) => p)
          .sort()
          .slice(0, limit);
        if (args.format === 'json') return JSON.stringify(hits);
        return hits.length === 0 ? 'No matches found.' : hits.join('\n');
      }
      case 'backlinks': {
        const { path: target } = requireFile(vault, args.path);
        const name = stripExt(target);
        const hits = [];
        for (const [p, c] of vault.files.entries()) {
          if (p === target) continue;
          if (linksOf(c).some((l) => l === name || l === basename(target))) hits.push(p);
        }
        if (has('total')) return String(hits.length);
        if (args.format === 'json') return hits.length === 0 ? 'No backlinks found.' : JSON.stringify(hits);
        return hits.length === 0 ? 'No backlinks found.' : hits.sort().join('\n');
      }
      case 'links': {
        const { content } = requireFile(vault, args.path);
        const names = new Set([...vault.files.keys()].map((p) => stripExt(p)));
        const lines = linksOf(content).map((t) => (names.has(t) ? t : `${t} (unresolved)`));
        if (has('total')) return String(lines.length);
        return lines.length === 0 ? 'No outgoing links.' : lines.join('\n');
      }
      case 'unresolved': {
        const names = new Set([...vault.files.keys()].map((p) => stripExt(p)));
        const rows = [];
        for (const [p, c] of vault.files.entries()) {
          for (const t of linksOf(c)) if (!names.has(t)) rows.push({ target: t, source: p });
        }
        if (has('total')) return String(rows.length);
        if (args.format === 'json') {
          return rows.length === 0 ? 'No unresolved links found.' : JSON.stringify(rows);
        }
        return rows.length === 0 ? 'No unresolved links found.'
          : rows.map((r) => (has('verbose') ? `${r.target}\t${r.source}` : r.target)).join('\n');
      }
      case 'orphans': {
        const incoming = new Map([...vault.files.keys()].map((p) => [stripExt(p), 0]));
        for (const [, c] of vault.files.entries()) {
          for (const t of linksOf(c)) if (incoming.has(t)) incoming.set(t, incoming.get(t) + 1);
        }
        const out = [...vault.files.keys()].filter((p) => (incoming.get(stripExt(p)) ?? 0) === 0);
        if (has('total')) return String(out.length);
        return out.sort().join('\n');
      }
      case 'deadends': {
        const out = [...vault.files.entries()].filter(([, c]) => linksOf(c).length === 0).map(([p]) => p);
        if (has('total')) return String(out.length);
        return out.sort().join('\n');
      }
      case 'outline': {
        const { content } = requireFile(vault, args.path);
        const heads = [];
        for (const line of content.split(/\r?\n/)) {
          const m = line.match(/^(#{1,6})\s+(.+)$/);
          if (m) heads.push({ level: m[1].length, text: m[2].trim() });
        }
        if (has('total')) return String(heads.length);
        if (args.format === 'json') return heads.length === 0 ? 'No headings found.' : JSON.stringify(heads);
        return heads.length === 0 ? 'No headings found.' : heads.map((h) => h.text).join('\n');
      }
      case 'tags': {
        const counts = new Map();
        for (const [, c] of vault.files.entries()) {
          for (const t of tagsOf(c)) counts.set(t, (counts.get(t) ?? 0) + 1);
        }
        const entries = [...counts.entries()].map(([name, count]) => ({ name, count }));
        if (has('total')) return String(entries.length);
        if (args.format === 'json') return entries.length === 0 ? 'No tags found.' : JSON.stringify(entries);
        return entries.length === 0 ? 'No tags found.' : entries.map((e) => `${e.name}\t${e.count}`).join('\n');
      }
      case 'properties': {
        const counts = new Map();
        const scope = args.path
          ? [requireFile(vault, args.path)]
          : [...vault.files.entries()].map(([p, c]) => ({ path: p, content: c }));
        for (const f of scope) {
          for (const k of Object.keys(frontmatterOf(f.content))) counts.set(k, (counts.get(k) ?? 0) + 1);
        }
        const entries = [...counts.entries()].map(([name, count]) => ({ name, type: 'text', count }));
        if (args.format === 'json') return entries.length === 0 ? 'No properties found.' : JSON.stringify(entries);
        return entries.length === 0 ? 'No properties found.' : entries.map((e) => `${e.name}: ${e.count}`).join('\n');
      }
      case 'property:read': {
        const { content } = requireFile(vault, args.path);
        const fm = frontmatterOf(content);
        return args.name in fm ? fm[args.name] : '';
      }
      case 'tasks': {
        const scope = args.path
          ? [requireFile(vault, args.path)]
          : [...vault.files.entries()].map(([p, c]) => ({ path: p, content: c }));
        const out = [];
        for (const f of scope) {
          f.content.split(/\r?\n/).forEach((line, i) => {
            const m = line.match(/^\s*[-*]\s+\[(.)\]\s+(.+)$/);
            if (m) out.push({ path: f.path, line: i + 1, status: m[1], text: m[2] });
          });
        }
        if (has('total')) return String(out.length);
        if (args.format === 'json') return JSON.stringify(out);
        return out.map((t) => `${t.path}:${t.line} [${t.status}] ${t.text}`).join('\n');
      }
      case 'templates': {
        const found = [...vault.files.keys()].filter((p) => p.startsWith('templates/'));
        if (has('total')) return String(found.length);
        return found.sort().join('\n');
      }
      case 'template:read': {
        const name = String(args.name ?? '');
        const target = [...vault.files.keys()].find((p) => p === `templates/${name}.md` || p === `templates/${name}`);
        if (!target) throw cliError(OBSIDIAN_CLI_ERROR.DOCUMENT_MISSING, `template not found: ${name}`);
        return vault.files.get(target);
      }
      case 'wordcount': {
        const { content } = requireFile(vault, args.path);
        const words = content.split(/\s+/).filter(Boolean).length;
        if (has('words')) return String(words);
        if (has('characters')) return String(content.length);
        return `words\t${words}\ncharacters\t${content.length}`;
      }
      case 'create': {
        const p = normalize(args.path ?? '');
        if (p === '') throw cliError(OBSIDIAN_CLI_ERROR.ARG_REQUIRED, 'path required');
        if (vault.files.has(p) && !has('overwrite')) {
          throw cliError(OBSIDIAN_CLI_ERROR.DOCUMENT_EXISTS, `file exists: ${p}`);
        }
        vault.files.set(p, String(args.content ?? ''));
        return '';
      }
      case 'append': {
        const { path: p, content } = requireFile(vault, args.path);
        const add = String(args.content ?? '');
        vault.files.set(p, has('inline') ? `${content}${add}` : `${content}\n${add}`);
        return '';
      }
      case 'prepend': {
        const { path: p, content } = requireFile(vault, args.path);
        const add = String(args.content ?? '');
        vault.files.set(p, has('inline') ? `${add}${content}` : `${add}\n${content}`);
        return '';
      }
      case 'property:set': {
        const { path: p, content } = requireFile(vault, args.path);
        const fm = frontmatterOf(content);
        fm[String(args.name ?? '')] = String(args.value ?? '');
        const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
        const head = Object.entries(fm).map(([k, v]) => `${k}: ${v}`).join('\n');
        vault.files.set(p, `---\n${head}\n---\n${body}`);
        return '';
      }
      case 'property:remove': {
        const { path: p, content } = requireFile(vault, args.path);
        const fm = frontmatterOf(content);
        delete fm[String(args.name ?? '')];
        const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
        const head = Object.entries(fm).map(([k, v]) => `${k}: ${v}`).join('\n');
        vault.files.set(p, head === '' ? body : `---\n${head}\n---\n${body}`);
        return '';
      }
      case 'daily:append':
      case 'daily:prepend': {
        const p = 'Daily.md';
        const prev = vault.files.get(p) ?? '# Daily';
        const add = String(args.content ?? '');
        vault.files.set(p, command === 'daily:append' ? `${prev}\n${add}` : `${add}\n${prev}`);
        return '';
      }
      case 'delete':
      case 'move':
      case 'rename':
      case 'history:restore':
      case 'sync:restore':
      case 'plugin:install':
      case 'theme:install':
      case 'command':
      case 'dev:cdp':
        throw cliError(OBSIDIAN_CLI_ERROR.COMMAND_FORBIDDEN, `forbidden in fake cli: ${command}`);
      default:
        throw cliError(OBSIDIAN_CLI_ERROR.CLI_INCOMPATIBLE, `unknown command: ${command}`);
    }
  }

  /** Runner 形状：与真实 Runner 一致（成功 resolve，失败 reject 稳定错误）。 */
  function createRunner() {
    return Object.freeze({
      executable: 'fake-obsidian',
      timeoutMs: 1000,
      maxStdoutBytes: 4 * 1024 * 1024,
      maxStderrBytes: 256 * 1024,
      async run(argv) {
        calls.push([...argv]);
        if (behavior.timeout) {
          throw cliError(OBSIDIAN_CLI_ERROR.CLI_TIMEOUT, 'fake timeout');
        }
        const startedAt = Date.now();
        const stdout = execute(argv);
        return { stdout, stderr: '', exitCode: 0, durationMs: Date.now() - startedAt };
      },
    });
  }

  return Object.freeze({
    vaults,
    calls,
    createRunner,
    /** 便于断言「某个命令一次都没被调用」。 */
    calledCommands: () => calls.map((c) => (c[0]?.startsWith('vault=') ? c[1] : c[0])),
  });
}
