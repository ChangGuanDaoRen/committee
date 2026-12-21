// 工具注册表（POC-03）。
//
// 本阶段只有三个模拟工具：不访问真实文件系统、不启动真实进程、不发起网络请求。
// 工具声明风险等级与参数 schema；技术门禁只认注册表里的事实，不信任调用方自报。

import { authError, AUTH_ERROR } from '../authorization/errors.mjs';

export const TOOL_REGISTRY_VERSION = 'poc-03-tool-registry-v1';

/** 参数 schema 的最小实现：只支持本阶段需要的形状，不引入 JSON Schema 依赖。 */
function validateArgs(schema, args) {
  if (!schema || typeof schema !== 'object') return { ok: true };
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, reason: 'args 必须是对象' };
  }
  const allowed = new Set(Object.keys(schema));
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) return { ok: false, reason: `未声明的参数：${key}` };
  }
  for (const [key, spec] of Object.entries(schema)) {
    const value = args[key];
    if (spec.required && (value === undefined || value === null)) {
      return { ok: false, reason: `缺少必填参数：${key}` };
    }
    if (value === undefined || value === null) continue;
    if (spec.type === 'string') {
      if (typeof value !== 'string') return { ok: false, reason: `参数 ${key} 必须是字符串` };
      if (spec.maxLength && value.length > spec.maxLength) {
        return { ok: false, reason: `参数 ${key} 超过长度上限 ${spec.maxLength}` };
      }
      if (spec.pattern && !spec.pattern.test(value)) {
        return { ok: false, reason: `参数 ${key} 格式不合法` };
      }
    } else if (spec.type === 'integer') {
      if (!Number.isInteger(value)) return { ok: false, reason: `参数 ${key} 必须是整数` };
      if (spec.min !== undefined && value < spec.min) return { ok: false, reason: `参数 ${key} 小于下限` };
      if (spec.max !== undefined && value > spec.max) return { ok: false, reason: `参数 ${key} 超过上限` };
    }
  }
  return { ok: true };
}

/** 危险路径与资源标识检查：本阶段虽然不碰真实文件，仍要拒绝明显非法的输入。 */
function assertSafeResourceId(value, field) {
  if (typeof value !== 'string') {
    throw authError(AUTH_ERROR.POLICY_DENIED, `${field} 必须是字符串`);
  }
  if (value.includes('\u0000')) {
    throw authError(AUTH_ERROR.POLICY_DENIED, `${field} 含控制字符`);
  }
  if (value.includes('..')) {
    throw authError(AUTH_ERROR.POLICY_DENIED, `${field} 含路径穿越片段：${value}`);
  }
  if (/^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('/') || value.startsWith('\\\\')) {
    throw authError(AUTH_ERROR.POLICY_DENIED, `${field} 不允许绝对路径：${value}`);
  }
  if (value.length > 200) {
    throw authError(AUTH_ERROR.POLICY_DENIED, `${field} 过长`);
  }
}

/**
 * 创建工具注册表。
 * @param {object} options
 * @param {function} [options.adapter] 模拟适配器（默认用内置 mock）
 */
export function createToolRegistry({ adapter = null } = {}) {
  const tools = new Map();

  function register(tool) {
    if (!tool || typeof tool !== 'object') throw authError(AUTH_ERROR.UNKNOWN_TOOL, '工具定义必须是对象');
    const required = ['toolId', 'version', 'riskLevel', 'action', 'argsSchema', 'handler'];
    for (const key of required) {
      if (tool[key] === undefined) {
        throw authError(AUTH_ERROR.UNKNOWN_TOOL, `工具定义缺少字段：${key}`);
      }
    }
    if (!['low', 'medium', 'high'].includes(tool.riskLevel)) {
      throw authError(AUTH_ERROR.UNKNOWN_TOOL, `工具风险等级非法：${tool.riskLevel}`);
    }
    if (tools.has(tool.toolId)) {
      throw authError(AUTH_ERROR.UNKNOWN_TOOL, `工具重复注册：${tool.toolId}`);
    }
    tools.set(tool.toolId, Object.freeze({
      toolId: tool.toolId,
      version: tool.version,
      riskLevel: tool.riskLevel,
      action: tool.action,
      argsSchema: tool.argsSchema,
      handler: tool.handler,
      // 允许的资源类型。未声明时默认只允许 'demo'（本阶段唯一合成资源域）。
      resourceTypes: Object.freeze([...(tool.resourceTypes ?? ['demo'])]),
      enabled: tool.enabled !== false,
      description: tool.description ?? '',
    }));
    return tools.get(tool.toolId);
  }

  function get(toolId) {
    return tools.get(toolId) ?? null;
  }

  function list() {
    return [...tools.values()];
  }

  /** 校验工具是否可用、版本是否匹配、参数是否合法。 */
  function validateInvocation({ toolId, toolVersion, args, resource }) {
    const tool = tools.get(toolId);
    if (!tool) return { ok: false, code: AUTH_ERROR.UNKNOWN_TOOL, reason: `未注册的工具：${toolId}` };
    if (!tool.enabled) return { ok: false, code: AUTH_ERROR.UNKNOWN_TOOL, reason: `工具未启用：${toolId}` };
    if (toolVersion !== undefined && toolVersion !== null && toolVersion !== tool.version) {
      return { ok: false, code: AUTH_ERROR.UNKNOWN_TOOL, reason: `工具版本不匹配：期望 ${tool.version}，收到 ${toolVersion}` };
    }
    const argCheck = validateArgs(tool.argsSchema, args ?? {});
    if (!argCheck.ok) {
      return { ok: false, code: AUTH_ERROR.POLICY_DENIED, reason: `参数不合法：${argCheck.reason}` };
    }
    // 资源类型：工具声明了 resourceTypes 后，请求必须显式提供匹配的类型。
    // fail-closed：缺 resource 或缺 type 一律拒绝，不得跳过检查。
    if (tool.resourceTypes.length > 0) {
      if (!resource || typeof resource !== 'object') {
        return { ok: false, code: AUTH_ERROR.UNKNOWN_RESOURCE, reason: '缺少资源描述，无法校验资源类型' };
      }
      if (typeof resource.type !== 'string' || !tool.resourceTypes.includes(resource.type)) {
        return {
          ok: false, code: AUTH_ERROR.UNKNOWN_RESOURCE,
          reason: `资源类型不允许：${String(resource.type)}（允许 ${tool.resourceTypes.join(',')}）`,
        };
      }
    }
    if (resource && resource.id !== undefined) {
      try { assertSafeResourceId(resource.id, 'resource.id'); }
      catch (error) { return { ok: false, code: AUTH_ERROR.POLICY_DENIED, reason: error.message }; }
    }
    return { ok: true, tool };
  }

  return Object.freeze({
    version: TOOL_REGISTRY_VERSION,
    register,
    get,
    list,
    validateInvocation,
    adapter,
  });
}

/**
 * 注册三个模拟工具。
 * 它们只返回合成结果，不做任何真实副作用。
 */
export function createSimulatedToolRegistry() {
  const registry = createToolRegistry();
  const invocations = [];

  registry.register({
    toolId: 'demo.read',
    version: '1.0.0',
    riskLevel: 'low',
    action: 'tool.invoke.read',
    description: '模拟读取（不访问真实文件）',
    argsSchema: {
      resourceId: { type: 'string', required: true, maxLength: 200 },
      maxBytes: { type: 'integer', required: false, min: 1, max: 1048576 },
    },
    handler: async ({ args }) => {
      invocations.push({ toolId: 'demo.read', args });
      return { ok: true, simulated: true, content: `simulated read of ${args.resourceId}` };
    },
  });

  registry.register({
    toolId: 'demo.write',
    version: '1.0.0',
    riskLevel: 'medium',
    action: 'tool.invoke.write',
    description: '模拟写入（不写真实文件）',
    argsSchema: {
      resourceId: { type: 'string', required: true, maxLength: 200 },
      payload: { type: 'string', required: true, maxLength: 65536 },
    },
    handler: async ({ args }) => {
      invocations.push({ toolId: 'demo.write', args });
      return { ok: true, simulated: true, written: args.payload.length };
    },
  });

  registry.register({
    toolId: 'demo.process',
    version: '1.0.0',
    riskLevel: 'high',
    action: 'tool.invoke.process',
    description: '模拟进程执行（不启动真实进程）',
    argsSchema: {
      command: { type: 'string', required: true, maxLength: 200 },
      timeoutMs: { type: 'integer', required: false, min: 1, max: 30000 },
    },
    handler: async ({ args }) => {
      invocations.push({ toolId: 'demo.process', args });
      return { ok: true, simulated: true, exitCode: 0, stdout: `simulated run of ${args.command}` };
    },
  });

  return Object.freeze({
    registry,
    __invocationsForTests: () => invocations.slice(),
  });
}
