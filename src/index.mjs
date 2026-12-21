// Committee 包入口（POC-02）。
//
// 对外只暴露「建一个组织存储 + 拿到领域服务」这一条路径，
// 避免调用方同时抓 store 与 service 后绕过领域规则写事件。

import { openOrgStore, inspectOrgStore } from './persistence/org-store.mjs';
import { createOrganizationService } from './domain/organization-service.mjs';
import { OrgDomainError, ORG_ERROR } from './domain/errors.mjs';
import { DB_SCHEMA_VERSION, EVENT_SCHEMA_VERSION, STREAM_ID } from './persistence/schema.mjs';
import { EVENT_TYPES, PRINCIPAL_KINDS, ROLE_SCOPES } from './domain/events.mjs';

/**
 * 打开一个组织实例。
 *
 * @param {object} options
 * @param {string} options.file 数据库文件路径或 ':memory:'
 * @returns {{store: object, org: object, close: function}}
 */
export function openCommittee({ file, busyTimeoutMs = 5000, wal = true } = {}) {
  const store = openOrgStore({ file, busyTimeoutMs, wal });
  const org = createOrganizationService(store);
  return {
    store,
    org,
    close() { store.close(); },
  };
}

export {
  openOrgStore,
  inspectOrgStore,
  createOrganizationService,
  OrgDomainError,
  ORG_ERROR,
  DB_SCHEMA_VERSION,
  EVENT_SCHEMA_VERSION,
  STREAM_ID,
  EVENT_TYPES,
  PRINCIPAL_KINDS,
  ROLE_SCOPES,
};
