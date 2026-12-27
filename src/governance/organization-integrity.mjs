// POC-13.2：委员会组织关系只读完整性检查（唯一口径；fail-closed）。
// 只报告事实，不修复、不删除；范围审计不泄露范围外对象详情。
// 依赖不可用（Work Store 缺失/读取异常、Snapshot 集合损坏）与孤儿归属不可定时一律 fail-closed。
import crypto from 'node:crypto';
import { canonicalJson } from '../persistence/canonical-json.mjs';

function sha(text) { return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex'); }

function finding(code, message, details = null, domain = 'governance') {
  return { domain, level: 'error', code, message, details };
}

/** 当前有效 Review 授权：active、未过期、委员会匹配、动作覆盖。 */
export function hasActiveReviewMandate(snapshot, review, nowMs = Date.now()) {
  if (!review || review.committeeId === undefined || review.committeeId === null) return false;
  const mandates = (snapshot.mandates ?? []).filter((m) => m.grantee_principal_id === review.reviewerPrincipalId
    && m.committee_id === review.committeeId && m.status === 'active');
  return mandates.some((m) => {
    if (typeof m.valid_from !== 'string' || typeof m.expires_at !== 'string') return false;
    const validFrom = Date.parse(m.valid_from);
    const expiresAt = Date.parse(m.expires_at);
    if (!Number.isFinite(validFrom) || !Number.isFinite(expiresAt)) return false;
    if (validFrom > nowMs || expiresAt <= nowMs) return false;
    let actions;
    try { actions = JSON.parse(m.actions_json); } catch { return false; }
    if (!Array.isArray(actions)) return false;
    return actions.includes('knowledge.work.review');
  });
}

/**
 * @param {object} input
 * @param {object} input.snapshot Org Store snapshot
 * @param {object|null} [input.workStore]
 * @param {string|null} [input.committeeId] 为 null 时做全局内部审计；公开 API 只传委员会
 * @param {boolean} [input.includeOrganization]
 * @param {boolean} [input.includeWork]
 */
export function auditOrganizationRelations({
  snapshot, workStore = null, committeeId = null, includeOrganization = true, includeWork = true,
  now = () => Date.now(),
}) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    return [finding('ORG_AUDIT_DEPENDENCY_UNAVAILABLE', '组织完整性审计需要有效的 snapshot', { dependency: 'snapshot' })];
  }
  const REQUIRED_COLLECTIONS = [
    'principals', 'committees', 'memberships', 'roleDefinitions', 'roleAssignments',
    'mandates', 'meetings', 'attendances', 'proposals', 'votes', 'ballots',
    'decisions', 'minutes', 'agendas', 'agendaItems', 'resolutions',
  ];
  // 兼容旧版测试传入的最小 partial snapshot；任何存在但非数组的集合都视为损坏输入。
  const invalid = REQUIRED_COLLECTIONS.filter((k) => k in snapshot && !Array.isArray(snapshot[k]));
  if (invalid.length > 0) {
    return [finding('ORG_AUDIT_DEPENDENCY_UNAVAILABLE',
      `组织快照集合类型非法：${invalid.join(', ')}`,
      { dependency: 'snapshot', invalidCollections: invalid })];
  }
  const col = (k) => (Array.isArray(snapshot[k]) ? snapshot[k] : []);
  if (REQUIRED_COLLECTIONS.every((k) => !(k in snapshot))) {
    return [finding('ORG_AUDIT_DEPENDENCY_UNAVAILABLE', '组织快照为空集合，无法证明审计覆盖度',
      { dependency: 'snapshot' })];
  }
  if (includeWork && (!workStore || typeof workStore.listWorks !== 'function')) {
    return [finding('WORK_AUDIT_DEPENDENCY_UNAVAILABLE', 'Work Store 缺失或不可用，无法审计组织引用',
      { dependency: 'workStore' }, 'work')];
  }
  const out = [];
  const scoped = committeeId !== null && committeeId !== undefined;
  const inScope = (cid) => !scoped || cid === committeeId;
  const push = (code, message, details, domain = 'governance') => {
    if (scoped && details?.ownerCommitteeId && details.ownerCommitteeId !== committeeId) return;
    out.push(finding(code, message, details, domain));
  };
  const safeDetails = (ownerId, ownerCid, extra = {}) => ({
    ownerId, ownerCommitteeId: ownerCid, ...extra,
  });

  const committees = new Map((col('committees') ?? []).map((c) => [c.committee_id, c]));
  const meetings = new Map((col('meetings') ?? []).map((m) => [m.meeting_id, m]));
  const agendas = new Map((col('agendas') ?? []).map((a) => [a.agenda_id, a]));
  const agendaItems = new Map((col('agendaItems') ?? []).map((i) => [i.agenda_item_id, i]));
  const proposals = new Map((col('proposals') ?? []).map((p) => [p.proposal_id, p]));
  const votes = new Map((col('votes') ?? []).map((v) => [v.vote_id, v]));
  const decisions = new Map((col('decisions') ?? []).map((d) => [d.decision_id, d]));
  const resolutions = new Map((col('resolutions') ?? []).map((r) => [r.resolution_id, r]));
  const minutes = new Map((col('minutes') ?? []).map((m) => [m.minutes_id, m]));
  const mandates = new Map((col('mandates') ?? []).map((m) => [m.mandate_id, m]));
  const memberships = new Map((col('memberships') ?? []).map((m) => [m.membership_id, m]));
  const principals = new Set(col('principals').map((p) => p.principal_id));
  const roleDefinitions = new Map(col('roleDefinitions').map((r) => [r.role_definition_id, r]));
  const roleAssignments = col('roleAssignments').length > 0 ? col('roleAssignments') : col('role_assignments');
  const ballots = col('ballots');

  if (includeOrganization) {
    // Membership → Principal / Committee
    for (const m of col('memberships')) {
      if (!inScope(m.committee_id)) continue;
      if (!principals.has(m.principal_id)) {
        push('ORG_MEMBERSHIP_PRINCIPAL_MISSING', `Membership ${m.membership_id} 指向不存在的 Principal`,
          safeDetails(m.membership_id, m.committee_id));
      }
      if (!committees.has(m.committee_id)) {
        push('ORG_MEMBERSHIP_COMMITTEE_MISSING', `Membership ${m.membership_id} 指向不存在的 Committee`,
          safeDetails(m.membership_id, m.committee_id));
      }
    }

    // RoleDefinition.semantic_key 委员会内唯一（历史 null 不参与冲突）
    const semanticKeys = new Map();
    for (const rd of col('roleDefinitions')) {
      if (!inScope(rd.committee_id)) continue;
      if (!committees.has(rd.committee_id)) {
        push('ORG_ROLE_DEFINITION_COMMITTEE_MISSING', `RoleDefinition ${rd.role_definition_id} 指向不存在的 Committee`,
          safeDetails(rd.role_definition_id, rd.committee_id));
      }
      if (rd.semantic_key === null || rd.semantic_key === undefined) continue;
      const key = `${rd.committee_id}\u0000${rd.semantic_key}`;
      if (semanticKeys.has(key)) {
        push('ORG_ROLE_SEMANTIC_KEY_DUPLICATE', `委员会内 Role semantic_key 重复：${rd.semantic_key}`,
          safeDetails(rd.role_definition_id, rd.committee_id));
      } else semanticKeys.set(key, rd);
    }

    // RoleAssignment → Membership / RoleDefinition 且同委员会
    for (const ra of roleAssignments) {
      const mem = memberships.get(ra.membership_id);
      const rd = roleDefinitions.get(ra.role_definition_id);
      const ownerCid = mem?.committee_id ?? rd?.committee_id ?? null;
      if (scoped && ownerCid === null) {
        push('ORG_ROLE_ASSIGNMENT_UNRESOLVED_SCOPE', 'RoleAssignment 归属无法确定（Membership/RoleDefinition 缺失）',
          { ownerId: ra.role_assignment_id, ownerCommitteeId: null });
        continue;
      }
      if (!inScope(ownerCid)) continue;
      if (!mem) {
        push('ORG_ROLE_ASSIGNMENT_MEMBERSHIP_MISSING', `RoleAssignment ${ra.role_assignment_id} 指向不存在的 Membership`,
          safeDetails(ra.role_assignment_id, ownerCid));
      }
      if (!rd) {
        push('ORG_ROLE_ASSIGNMENT_ROLE_DEFINITION_MISSING', `RoleAssignment ${ra.role_assignment_id} 指向不存在的 RoleDefinition`,
          safeDetails(ra.role_assignment_id, ownerCid));
      }
      if (mem && rd && mem.committee_id !== rd.committee_id) {
        push('ORG_ROLE_ASSIGNMENT_COMMITTEE_MISMATCH', 'RoleAssignment 的 Membership 与 RoleDefinition 不属于同一委员会',
          safeDetails(ra.role_assignment_id, ownerCid));
      }
    }

    // Ballot → Vote / Membership，且 Vote 与 Membership 归属一致
    for (const b of ballots) {
      const vote = votes.get(b.vote_id);
      const mem = memberships.get(b.membership_id);
      const ownerCid = vote?.committee_id ?? mem?.committee_id ?? null;
      if (scoped && ownerCid === null) {
        push('ORG_BALLOT_UNRESOLVED_SCOPE', 'Ballot 归属无法确定（Vote/Membership 缺失）',
          { ownerId: `${b.vote_id}:${b.membership_id}`, ownerCommitteeId: null });
        continue;
      }
      if (!inScope(ownerCid)) continue;
      if (!vote) {
        push('ORG_BALLOT_VOTE_MISSING', `Ballot 指向不存在的 Vote`,
          safeDetails(`${b.vote_id}:${b.membership_id}`, ownerCid));
      }
      if (!mem) {
        push('ORG_BALLOT_MEMBERSHIP_MISSING', `Ballot 指向不存在的 Membership`,
          safeDetails(`${b.vote_id}:${b.membership_id}`, ownerCid));
      }
      if (vote && mem && vote.committee_id !== mem.committee_id) {
        push('ORG_BALLOT_COMMITTEE_MISMATCH', 'Ballot 的 Vote 与 Membership 不属于同一委员会',
          safeDetails(`${b.vote_id}:${b.membership_id}`, ownerCid));
      }
    }

    // 委员会父子无环
    for (const c of col('committees')) {
      if (!inScope(c.committee_id)) continue;
      if (c.parent_committee_id === c.committee_id || c.parent_id === c.committee_id) {
        push('ORG_COMMITTEE_SELF_PARENT', `Committee ${c.committee_id} 把自己当父委员会`, safeDetails(c.committee_id, c.committee_id));
      } else if ((c.parent_committee_id || c.parent_id) && !committees.has(c.parent_committee_id ?? c.parent_id)) {
        push('ORG_COMMITTEE_PARENT_MISSING', `Committee ${c.committee_id} 的父委员会不存在`, safeDetails(c.committee_id, c.committee_id));
      }
      const seen = new Set([c.committee_id]);
      let cur = c;
      while (cur.parent_committee_id ?? cur.parent_id) {
        const pid = cur.parent_committee_id ?? cur.parent_id;
        if (seen.has(pid)) { push('COMMITTEE_PARENT_CYCLE', '委员会父子关系形成环', safeDetails(c.committee_id, c.committee_id)); break; }
        seen.add(pid);
        cur = committees.get(pid);
        if (!cur) break;
      }
    }

    // Proposal / Vote / Decision 基础引用
    for (const p of col('proposals') ?? []) {
      if (!inScope(p.committee_id)) continue;
      const mt = meetings.get(p.meeting_id);
      if (!mt) push('PROPOSAL_MEETING_MISSING', `提案 ${p.proposal_id} 指向不存在的会议`, safeDetails(p.proposal_id, p.committee_id));
      else if (mt.committee_id !== p.committee_id) push('PROPOSAL_MEETING_OUT_OF_SCOPE_REFERENCE', '提案与会议不属于同一委员会', safeDetails(p.proposal_id, p.committee_id));
    }
    for (const v of col('votes') ?? []) {
      if (!inScope(v.committee_id)) continue;
      const p = proposals.get(v.proposal_id);
      const mt = meetings.get(v.meeting_id);
      if (!p) push('VOTE_PROPOSAL_MISSING', `表决 ${v.vote_id} 引用的提案不存在`, safeDetails(v.vote_id, v.committee_id));
      else if (!mt) push('VOTE_MEETING_MISSING', `表决 ${v.vote_id} 引用的会议不存在`, safeDetails(v.vote_id, v.committee_id));
      else if (p.meeting_id !== v.meeting_id || p.committee_id !== v.committee_id || mt.committee_id !== v.committee_id) {
        push('VOTE_REFERENCE_MISMATCH', '表决、提案、会议归属不一致', safeDetails(v.vote_id, v.committee_id));
      }
    }
    for (const d of col('decisions') ?? []) {
      if (!inScope(d.committee_id)) continue;
      const mt = meetings.get(d.meeting_id);
      const p = proposals.get(d.proposal_id);
      const v = votes.get(d.vote_id);
      if (!p) push('DECISION_PROPOSAL_MISSING', `决议 ${d.decision_id} 引用的提案不存在`, safeDetails(d.decision_id, d.committee_id));
      else if (!mt) push('DECISION_MEETING_MISSING', `决议 ${d.decision_id} 引用的会议不存在`, safeDetails(d.decision_id, d.committee_id));
      else if (!v) push('DECISION_VOTE_MISSING', `决议 ${d.decision_id} 引用的表决不存在`, safeDetails(d.decision_id, d.committee_id));
      else if (p.meeting_id !== d.meeting_id || p.committee_id !== d.committee_id
        || v.proposal_id !== d.proposal_id || v.meeting_id !== d.meeting_id || v.committee_id !== d.committee_id
        || mt.committee_id !== d.committee_id) {
        push('DECISION_REFERENCE_MISMATCH', '决议、表决、提案、会议归属不一致', safeDetails(d.decision_id, d.committee_id));
      }
    }

    // Agenda / AgendaItem
    for (const a of col('agendas') ?? []) {
      const mt = meetings.get(a.meeting_id);
      const ownerCid = mt?.committee_id ?? a.committee_id;
      if (!inScope(ownerCid)) continue;
      if (!mt) push('AGENDA_MEETING_MISSING', `议程 ${a.agenda_id} 指向不存在的会议`, safeDetails(a.agenda_id, ownerCid));
      else if (mt.committee_id !== a.committee_id) push('AGENDA_COMMITTEE_MISMATCH', '议程与会议不属于同一委员会', safeDetails(a.agenda_id, ownerCid));
      const items = (col('agendaItems') ?? []).filter((i) => i.agenda_id === a.agenda_id).sort((x, y) => x.sequence - y.sequence);
      if (a.status === 'frozen' && a.content_hash) {
        const actual = sha(canonicalJson(items.map((x) => ({
          agendaItemId: x.agenda_item_id, sequence: x.sequence, title: x.title,
          description: x.description ?? null, itemType: x.item_type, proposalId: x.proposal_id ?? null,
        }))));
        if (actual !== a.content_hash) push('AGENDA_CONTENT_HASH_MISMATCH', `议程 ${a.agenda_id} 实际内容与 Hash 不一致`, safeDetails(a.agenda_id, ownerCid));
      }
      if (mt && mt.agenda_id === a.agenda_id && mt.agenda_content_hash && mt.agenda_content_hash !== a.content_hash) {
        push('MEETING_AGENDA_HASH_MISMATCH', '会议开启时绑定的议程 Hash 与议程当前 Hash 不一致', safeDetails(a.agenda_id, ownerCid));
      }
    }
    for (const i of col('agendaItems')) {
      const a = agendas.get(i.agenda_id);
      if (!a) {
        if (!scoped) push('AGENDA_ITEM_AGENDA_MISSING', `议程项 ${i.agenda_item_id} 指向不存在的议程`, null);
        else push('AGENDA_ITEM_UNRESOLVED_SCOPE', '议程项所属议程缺失，归属无法确定',
          { ownerId: i.agenda_item_id, ownerCommitteeId: null });
        continue;
      }
      const ownerCid = meetings.get(a.meeting_id)?.committee_id ?? a.committee_id;
      if (scoped && ownerCid === undefined) {
        push('AGENDA_ITEM_UNRESOLVED_SCOPE', '议程项归属委员会无法确定',
          { ownerId: i.agenda_item_id, ownerCommitteeId: null });
        continue;
      }
      if (!inScope(ownerCid)) continue;
      if (i.proposal_id) {
        const p = proposals.get(i.proposal_id);
        if (!p) push('AGENDA_ITEM_PROPOSAL_MISSING', `议程项 ${i.agenda_item_id} 引用的提案不存在`, safeDetails(i.agenda_item_id, ownerCid));
        else if (p.meeting_id !== a.meeting_id || p.committee_id !== a.committee_id) {
          push('AGENDA_ITEM_PROPOSAL_OUT_OF_SCOPE_REFERENCE', '议程项与提案不属于同一会议/委员会', safeDetails(i.agenda_item_id, ownerCid));
        }
      }
    }

    // Resolution
    const issuedByDecision = new Map();
    for (const r of col('resolutions') ?? []) {
      const ownerCid = decisions.get(r.decision_id)?.committee_id
        ?? meetings.get(r.meeting_id)?.committee_id ?? r.committee_id;
      if (!inScope(ownerCid)) continue;
      const d = decisions.get(r.decision_id);
      if (!d || !meetings.has(r.meeting_id) || !proposals.has(r.proposal_id) || !committees.has(r.committee_id)) {
        push('RESOLUTION_REFERENCE_MISSING', `正式决议 ${r.resolution_id} 引用不存在`, safeDetails(r.resolution_id, ownerCid));
      } else {
        if (r.committee_id !== ownerCid) push('RESOLUTION_COMMITTEE_MISMATCH', '正式决议与 Decision/Meeting 委员会不一致', safeDetails(r.resolution_id, ownerCid));
        if (d.outcome !== 'adopted') push('RESOLUTION_DECISION_NOT_ADOPTED', '正式决议来自非 adopted Decision', safeDetails(r.resolution_id, ownerCid));
        if (d.meeting_id !== r.meeting_id || d.proposal_id !== r.proposal_id || d.committee_id !== r.committee_id) {
          push('RESOLUTION_DECISION_MISMATCH', '正式决议与 Decision/Meeting/Proposal 归属不一致', safeDetails(r.resolution_id, ownerCid));
        }
      }
      if (r.agenda_item_id) {
        const item = agendaItems.get(r.agenda_item_id);
        const ag = item ? agendas.get(item.agenda_id) : null;
        if (!item || !ag) push('RESOLUTION_AGENDA_ITEM_MISSING', '正式决议引用不存在的议程项', safeDetails(r.resolution_id, ownerCid));
        else if (ag.meeting_id !== r.meeting_id || ag.committee_id !== r.committee_id
          || (item.proposal_id && item.proposal_id !== r.proposal_id)) {
          push('RESOLUTION_AGENDA_ITEM_OUT_OF_SCOPE_REFERENCE', '正式决议与议程项归属不一致', safeDetails(r.resolution_id, ownerCid));
        }
      }
      const expected = sha(canonicalJson({ decisionId: r.decision_id, committeeId: r.committee_id, meetingId: r.meeting_id,
        proposalId: r.proposal_id, title: r.title, body: r.body, version: r.version }));
      if (expected !== r.content_hash) push('RESOLUTION_CONTENT_HASH_MISMATCH', `正式决议 ${r.resolution_id} 内容 Hash 不一致`, safeDetails(r.resolution_id, ownerCid));
      if (r.status === 'issued') {
        const list = issuedByDecision.get(r.decision_id) ?? [];
        list.push(r);
        issuedByDecision.set(r.decision_id, list);
      }
    }
    for (const [decisionId, list] of issuedByDecision) {
      if (list.length > 1) push('RESOLUTION_MULTIPLE_ISSUED', '同一 Decision 存在多份 issued 正式决议', safeDetails(decisionId, list[0].committee_id));
    }

    // Minutes 组织关联
    for (const m of col('minutes') ?? []) {
      const mt = meetings.get(m.meeting_id);
      if (!mt) { if (!scoped) push('MINUTES_MEETING_MISSING', `纪要 ${m.minutes_id} 指向不存在的会议`, null); continue; }
      if (!inScope(mt.committee_id)) continue;
      const cid = mt.committee_id;
      if (sha(m.content) !== m.content_hash) push('MINUTES_CONTENT_HASH_MISMATCH', `纪要 ${m.minutes_id} 内容 Hash 不一致`, safeDetails(m.minutes_id, cid));
      if (m.agenda_id) {
        const a = agendas.get(m.agenda_id);
        if (!a) push('MINUTES_AGENDA_MISSING', '纪要引用不存在的议程', safeDetails(m.minutes_id, cid));
        else if (a.meeting_id !== m.meeting_id || a.committee_id !== cid) push('MINUTES_AGENDA_OUT_OF_SCOPE_REFERENCE', '纪要与议程不属于同一会议/委员会', safeDetails(m.minutes_id, cid));
      }
      for (const did of JSON.parse(m.decision_ids_json ?? '[]')) {
        const d = decisions.get(did);
        if (!d) push('MINUTES_DECISION_MISSING', '纪要引用不存在的 Decision', safeDetails(m.minutes_id, cid));
        else if (d.meeting_id !== m.meeting_id || d.committee_id !== cid) push('MINUTES_DECISION_OUT_OF_SCOPE_REFERENCE', '纪要与 Decision 不属于同一会议/委员会', safeDetails(m.minutes_id, cid));
      }
      for (const iid of JSON.parse(m.agenda_item_ids_json ?? '[]')) {
        const item = agendaItems.get(iid);
        const a = item ? agendas.get(item.agenda_id) : null;
        if (!item || !a) push('MINUTES_AGENDA_ITEM_MISSING', '纪要引用不存在的议程项', safeDetails(m.minutes_id, cid));
        else if (a.meeting_id !== m.meeting_id || a.committee_id !== cid
          || (m.agenda_id && item.agenda_id !== m.agenda_id)) push('MINUTES_AGENDA_ITEM_OUT_OF_SCOPE_REFERENCE', '纪要与议程项归属不一致', safeDetails(m.minutes_id, cid));
      }
      for (const pid of JSON.parse(m.proposal_ids_json ?? '[]')) {
        const p = proposals.get(pid);
        if (!p || p.meeting_id !== m.meeting_id || p.committee_id !== cid) push('MINUTES_PROPOSAL_MISMATCH', '纪要引用不存在或跨会议/委员会的提案', safeDetails(m.minutes_id, cid));
      }
      for (const rid of JSON.parse(m.resolution_ids_json ?? '[]')) {
        const r = resolutions.get(rid);
        if (!r || r.meeting_id !== m.meeting_id || r.committee_id !== cid) push('MINUTES_RESOLUTION_MISMATCH', '纪要引用不存在或跨会议/委员会的正式决议', safeDetails(m.minutes_id, cid));
      }
    }

    // Mandate 来源引用
    for (const m of col('mandates') ?? []) {
      if (!inScope(m.committee_id)) continue;
      if (m.basis_decision_id && !decisions.has(m.basis_decision_id)) {
        push('MANDATE_DECISION_MISSING', `Mandate ${m.mandate_id} 的依据 Decision 不存在`, safeDetails(m.mandate_id, m.committee_id));
      }
      if (m.basis_resolution_id) {
        const r = resolutions.get(m.basis_resolution_id);
        if (!r) push('MANDATE_RESOLUTION_MISSING', `Mandate ${m.mandate_id} 的依据 Resolution 不存在`, safeDetails(m.mandate_id, m.committee_id));
        else if (r.decision_id !== m.basis_decision_id || r.committee_id !== m.committee_id) {
          push('MANDATE_RESOLUTION_MISMATCH', `Mandate ${m.mandate_id} 与依据 Resolution 不一致`, safeDetails(m.mandate_id, m.committee_id));
        }
      }
    }
  }

  if (includeWork) {
    let works = [];
    try {
      works = workStore.listWorks(scoped ? { committeeId } : {});
      if (!Array.isArray(works)) throw new Error('listWorks 返回非数组');
    } catch {
      out.push(finding('WORK_AUDIT_DEPENDENCY_UNAVAILABLE', 'Work Store 不可读，无法审计组织引用', { dependency: 'workStore' }, 'work'));
      return out;
    }
    for (const w of works) {
      const cid = w.committeeId;
      if (!inScope(cid)) continue;
      if (!committees.has(cid)) push('WORKPACKAGE_COMMITTEE_MISSING', `WorkPackage ${w.workId} 的委员会不存在`, safeDetails(w.workId, cid), 'work');
      if (w.resolutionId) {
        const r = resolutions.get(w.resolutionId);
        if (!r) push('WORKPACKAGE_RESOLUTION_MISSING', `WorkPackage ${w.workId} 引用不存在的 Resolution`, safeDetails(w.workId, cid), 'work');
        else if (r.committee_id !== cid) push('WORKPACKAGE_RESOLUTION_OUT_OF_SCOPE_REFERENCE', 'WorkPackage 与 Resolution 不属于同一委员会', safeDetails(w.workId, cid), 'work');
        else if (r.status !== 'issued') push('WORKPACKAGE_RESOLUTION_NOT_ISSUED', `WorkPackage ${w.workId} 引用已失效 Resolution`, safeDetails(w.workId, cid), 'work');
      }
      if (w.agendaItemId) {
        const item = agendaItems.get(w.agendaItemId);
        const a = item ? agendas.get(item.agenda_id) : null;
        if (!item || !a) push('WORKPACKAGE_AGENDA_ITEM_MISSING', `WorkPackage ${w.workId} 引用不存在的 AgendaItem`, safeDetails(w.workId, cid), 'work');
        else if (a.committee_id !== cid) push('WORKPACKAGE_AGENDA_ITEM_OUT_OF_SCOPE_REFERENCE', 'WorkPackage 与 AgendaItem 不属于同一委员会', safeDetails(w.workId, cid), 'work');
      }
      if (w.mandateId) {
        const m = mandates.get(w.mandateId);
        if (!m) push('WORKPACKAGE_MANDATE_MISSING', `WorkPackage ${w.workId} 引用不存在的 Mandate`, safeDetails(w.workId, cid), 'work');
        else if (m.committee_id !== cid) push('WORKPACKAGE_MANDATE_OUT_OF_SCOPE_REFERENCE', 'WorkPackage 与 Mandate 不属于同一委员会', safeDetails(w.workId, cid), 'work');
      }
      let reviews = [];
      try {
        reviews = workStore.listReviews(w.workId);
        if (!Array.isArray(reviews)) throw new Error('listReviews 返回非数组');
      } catch {
        out.push(finding('WORK_AUDIT_DEPENDENCY_UNAVAILABLE', `WorkPackage ${w.workId} 的 Review 读取失败`, { dependency: 'workStore.listReviews', workId: w.workId }, 'work'));
        continue;
      }
      let latestSnapshot = null;
      try {
        const latest = typeof workStore.latestEvidenceSnapshot === 'function' ? workStore.latestEvidenceSnapshot(w.workId) : null;
        latestSnapshot = latest && typeof workStore.getEvidenceSnapshot === 'function'
          ? workStore.getEvidenceSnapshot(latest.snapshotId) : null;
        if (latest && !latestSnapshot) throw new Error('Evidence Snapshot 读取失败');
      } catch {
        out.push(finding('WORK_AUDIT_DEPENDENCY_UNAVAILABLE', `WorkPackage ${w.workId} 的 Evidence Snapshot 读取失败`, { dependency: 'workStore.getEvidenceSnapshot', workId: w.workId }, 'work'));
      }
      if (latestSnapshot && latestSnapshot.snapshotHashValid !== true) {
        push('WORKPACKAGE_EVIDENCE_HASH_INVALID', `WorkPackage ${w.workId} 的 Evidence Snapshot Hash 无效`, safeDetails(w.workId, cid), 'work');
      }
      for (const rev of reviews) {
        if (rev.workId !== w.workId || rev.committeeId !== cid) {
          push('WORKPACKAGE_REVIEW_BINDING_MISMATCH', `WorkPackage ${w.workId} 的 Review 绑定不一致`, safeDetails(w.workId, cid), 'work');
        }
        if (rev.reviewerPrincipalId && `principal:${rev.reviewerPrincipalId}` === w.createdBy) {
          push('WORKPACKAGE_REVIEW_SELF_APPROVAL', `WorkPackage ${w.workId} 存在执行者自复核`, safeDetails(w.workId, cid), 'work');
        }
        if (rev.reviewerPrincipalId && !principals.has(rev.reviewerPrincipalId)) {
          push('WORKPACKAGE_REVIEWER_MISSING', `WorkPackage ${w.workId} 的 Reviewer Principal 不存在`, safeDetails(w.workId, cid), 'work');
        }
        if (rev.membershipId) {
          const mem = memberships.get(rev.membershipId);
          if (!mem) push('WORKPACKAGE_REVIEW_MEMBERSHIP_MISSING', `WorkPackage ${w.workId} 的 Reviewer Membership 不存在`, safeDetails(w.workId, cid), 'work');
          else if (mem.status !== 'active' || mem.principal_id !== rev.reviewerPrincipalId || mem.committee_id !== cid) {
            push('WORKPACKAGE_REVIEW_MEMBERSHIP_INVALID', `WorkPackage ${w.workId} 的 Reviewer Membership 已失效或归属错误`, safeDetails(w.workId, cid), 'work');
          }
        }
        if (w.status === 'completed' && rev.decision === 'approved' && !hasActiveReviewMandate(snapshot, rev, now())) {
          push('WORKPACKAGE_REVIEW_MANDATE_INVALID', `WorkPackage ${w.workId} 完成时依赖的 Review 授权已失效`, safeDetails(w.workId, cid), 'work');
        }
        if (latestSnapshot && rev.evidenceSnapshotHash && rev.evidenceSnapshotHash !== latestSnapshot.evidenceHash) {
          push('WORKPACKAGE_REVIEW_EVIDENCE_MISMATCH', `WorkPackage ${w.workId} 的 Review 绑定 Evidence 与最新 Snapshot 不一致`, safeDetails(w.workId, cid), 'work');
        }
      }
      if (w.status === 'completed' && !reviews.some((r) => r.decision === 'approved')) {
        push('WORKPACKAGE_COMPLETED_WITHOUT_REVIEW', `WorkPackage ${w.workId} 已完成但没有 approved Review`, safeDetails(w.workId, cid), 'work');
      }
    }
  }
  return out;
}
