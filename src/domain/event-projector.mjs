// 事件投影（POC-02）。
//
// 为什么要有「写库」和「内存」两套实现：
// - 写库版：正常写入与投影重建时更新 SQLite 表。
// - 内存版：一致性自检时在内存里重放同一批事件，与库里的投影比对。
// 两者必须对同一事件序列得到等价结果，否则自检就失去意义。
// 为降低分叉风险，两个版本共享同一份「事件 → 记录」的纯计算函数（derive）。
//
// 旧事件兼容（POC-01 的 MembershipGranted 带 role）：
// - 旧事件不修改 payload。
// - 重放时若发现合法 role，确定性生成 RoleDefinition 与 RoleAssignment。
// - ID 由事件 id + role 名派生，保证每次重建得到同一 ID。
// - assignedBy 用原始事件的 actorRef。

import crypto from 'node:crypto';
import { domainError, ORG_ERROR } from './errors.mjs';
import { canonicalJson } from '../persistence/canonical-json.mjs';
import { ROLE_SCOPES } from './events.mjs';

/** 由字符串稳定派生 ID（不随机，保证重建一致）。 */
export function deriveId(prefix, ...parts) {
  const digest = crypto.createHash('sha256').update(parts.join('\u0000'), 'utf8').digest('hex');
  return `${prefix}-${digest.slice(0, 16)}`;
}

/**
 * 纯计算：把一条事件翻译成「要写入哪些投影行」。
 * 返回 { principals, committees, memberships, roleDefinitions, roleAssignments } 的增量数组。
 * 不读库、不写库，只根据事件本身决定。
 */
export function deriveProjectionRows(event) {
  const p = event.payload ?? {};
  const at = event.recordedAt;
  const out = {
    principals: [], committees: [], memberships: [], roleDefinitions: [], roleAssignments: [],
    mandates: [], delegations: [],
    // POC-05 治理投影
    meetings: [], attendances: [], proposals: [], votes: [], ballots: [],
    decisions: [], minutes: [],
    // POC-13 组织实体化投影
    agendas: [], agendaItems: [], resolutions: [],
  };

  switch (event.eventType) {
    case 'PrincipalRegistered':
      out.principals.push({
        principal_id: p.principalId,
        kind: p.kind,
        display_name: p.displayName,
        created_at: at,
      });
      return out;

    case 'CommitteeCreated':
      out.committees.push({
        committee_id: p.committeeId,
        name: p.name,
        parent_id: p.parentCommitteeId ?? null,
        status: 'active',
        charter_revision_ref: p.charterRevisionRef ?? null,
        created_at: at,
      });
      return out;

    case 'CommitteeParentChanged':
      out.committees.push({ committee_id: p.committeeId, parent_id: p.parentCommitteeId ?? null });
      return out;

    case 'CommitteeArchived':
      out.committees.push({ committee_id: p.committeeId, status: 'archived' });
      return out;

    case 'MembershipGranted': {
      out.memberships.push({
        membership_id: p.membershipId,
        principal_id: p.principalId,
        committee_id: p.committeeId,
        granted_at: at,
        revoked_at: null,
        status: 'active',
      });
      // 旧事件兼容：POC-01 的 payload 可能带 role。
      if (p.role !== undefined) {
        const legacy = deriveLegacyRole(event, p.role);
        out.roleDefinitions.push(legacy.roleDefinition);
        out.roleAssignments.push(legacy.roleAssignment);
      }
      return out;
    }

    case 'MembershipRevoked':
      out.memberships.push({
        membership_id: p.membershipId,
        status: 'revoked',
        revoked_at: at,
      });
      return out;

    case 'RoleDefined':
      out.roleDefinitions.push({
        role_definition_id: p.roleDefinitionId,
        committee_id: p.committeeId,
        name: p.name,
        scope: p.scope,
        semantic_key: p.semanticKey ?? null,
        defined_at: at,
      });
      return out;

    case 'RoleAssigned':
      out.roleAssignments.push({
        role_assignment_id: p.roleAssignmentId,
        membership_id: p.membershipId,
        role_definition_id: p.roleDefinitionId,
        assigned_by: p.assignedBy,
        assigned_at: at,
        revoked_at: null,
        status: 'active',
      });
      return out;

    case 'RoleAssignmentRevoked':
      out.roleAssignments.push({
        role_assignment_id: p.roleAssignmentId,
        status: 'revoked',
        revoked_at: at,
      });
      return out;

    case 'MandateIssued':
      out.mandates.push({
        mandate_id: p.mandateId,
        issuer_principal_id: p.issuerPrincipalId,
        grantee_principal_id: p.granteePrincipalId,
        committee_id: p.committeeId,
        membership_id: p.membershipId,
        basis_role_assignment_id: p.basisRoleAssignmentId ?? null,
        actions_json: canonicalJson(p.actions),
        tool_ids_json: canonicalJson(p.toolIds),
        resource_scope_json: canonicalJson(p.resourceScope),
        constraints_json: canonicalJson(p.constraints),
        valid_from: p.validFrom,
        expires_at: p.expiresAt,
        delegable: p.delegable ? 1 : 0,
        max_delegation_depth: p.maxDelegationDepth,
        parent_mandate_id: p.parentMandateId ?? null,
        delegation_id: p.delegationId ?? null,
        policy_version: p.policyVersion,
        status: 'active',
        issued_at: at,
        revoked_at: null,
        request_fingerprint: event.requestHash ?? '',
        basis_decision_id: p.basisDecisionId ?? null,
        basis_resolution_id: p.basisResolutionId ?? null,
      });
      return out;

    case 'MandateRevoked':
      out.mandates.push({
        mandate_id: p.mandateId,
        status: 'revoked',
        revoked_at: at,
      });
      return out;

    case 'DelegationCreated':
      out.delegations.push({
        delegation_id: p.delegationId,
        source_mandate_id: p.sourceMandateId,
        child_mandate_id: p.childMandateId,
        delegator_principal_id: p.delegatorPrincipalId,
        delegatee_principal_id: p.delegateePrincipalId,
        depth: p.depth,
        status: 'active',
        created_at: at,
        revoked_at: null,
      });
      return out;

    case 'DelegationRevoked':
      out.delegations.push({
        delegation_id: p.delegationId,
        status: 'revoked',
        revoked_at: at,
      });
      return out;

    // ---- POC-05 治理事件 ----

    case 'MeetingScheduled':
      out.meetings.push({
        meeting_id: p.meetingId,
        committee_id: p.committeeId,
        title: p.title,
        description: p.description ?? '',
        scheduled_at: p.scheduledAt ?? null,
        opened_at: null,
        closed_at: null,
        status: 'scheduled',
        rule_set_id: p.ruleSetId,
        rule_set_version: p.ruleSetVersion,
        rule_set_fingerprint: p.ruleSetFingerprint,
        electorate_json: canonicalJson([]),
        electorate_snapshot_hash: null,
        created_by: p.createdBy,
        created_at: at,
        cancelled_at: null,
      });
      return out;

    case 'MeetingOpened':
      out.meetings.push({
        meeting_id: p.meetingId,
        status: 'open',
        opened_at: at,
        electorate_json: canonicalJson(p.electorateMembershipIds),
        electorate_snapshot_hash: p.electorateSnapshotHash,
        rule_set_id: p.ruleSetId,
        rule_set_version: p.ruleSetVersion,
        rule_set_fingerprint: p.ruleSetFingerprint,
        agenda_id: p.agendaId ?? null,
        agenda_content_hash: p.agendaContentHash ?? null,
      });
      return out;

    case 'MeetingAttendanceRecorded':
      out.attendances.push({
        meeting_id: p.meetingId,
        membership_id: p.membershipId,
        principal_id: p.principalId,
        recorded_at: p.recordedAt ?? at,
      });
      return out;

    case 'MeetingClosed':
      out.meetings.push({
        meeting_id: p.meetingId,
        status: 'closed',
        closed_at: p.closedAt ?? at,
      });
      return out;

    case 'MeetingCancelled':
      out.meetings.push({
        meeting_id: p.meetingId,
        status: 'cancelled',
        cancelled_at: p.cancelledAt ?? at,
      });
      return out;

    case 'ProposalSubmitted':
      out.proposals.push({
        proposal_id: p.proposalId,
        meeting_id: p.meetingId,
        committee_id: p.committeeId,
        proposer_principal_id: p.proposerPrincipalId,
        proposer_membership_id: p.proposerMembershipId,
        title: p.title,
        description: p.description ?? '',
        proposal_type: p.proposalType ?? 'general',
        mandate_intent_json: p.mandateIntent ? canonicalJson(p.mandateIntent) : null,
        revision: p.revision,
        status: 'submitted',
        created_at: at,
        updated_at: at,
      });
      return out;

    case 'ProposalAmended':
      out.proposals.push({
        proposal_id: p.proposalId,
        revision: p.revision,
        title: p.title,
        description: p.description ?? '',
        mandate_intent_json: p.mandateIntent ? canonicalJson(p.mandateIntent) : null,
        updated_at: at,
      });
      return out;

    case 'ProposalWithdrawn':
      out.proposals.push({
        proposal_id: p.proposalId,
        status: 'withdrawn',
        updated_at: at,
      });
      return out;

    case 'ProposalDeferred':
      out.proposals.push({
        proposal_id: p.proposalId,
        status: 'deferred',
        updated_at: at,
      });
      return out;

    case 'VoteOpened':
      out.votes.push({
        vote_id: p.voteId,
        meeting_id: p.meetingId,
        proposal_id: p.proposalId,
        committee_id: p.committeeId,
        rule_set_id: p.ruleSetId,
        rule_set_version: p.ruleSetVersion,
        rule_set_fingerprint: p.ruleSetFingerprint,
        opened_at: p.openedAt ?? at,
        closed_at: null,
        eligible_json: canonicalJson(p.eligibleMembershipIds),
        attending_json: canonicalJson(p.attendingMembershipIds),
        quorum_required: p.quorumRequired,
        quorum_achieved: null,
        for_count: null,
        against_count: null,
        abstain_count: null,
        attending_count: null,
        eligible_count: null,
        outcome: null,
        status: 'open',
        proposal_revision: p.proposalRevision,
      });
      // 同时把 Proposal 置为 voting
      out.proposals.push({
        proposal_id: p.proposalId,
        status: 'voting',
        updated_at: at,
      });
      return out;

    case 'VoteCast':
      out.ballots.push({
        vote_id: p.voteId,
        membership_id: p.membershipId,
        principal_id: p.principalId,
        choice: p.choice,
        cast_at: p.castAt ?? at,
      });
      return out;

    case 'VoteClosed':
      out.votes.push({
        vote_id: p.voteId,
        closed_at: p.closedAt ?? at,
        status: 'closed',
        outcome: p.outcome,
        quorum_required: p.quorumRequired,
        quorum_achieved: p.quorumAchieved ? 1 : 0,
        for_count: p.forCount,
        against_count: p.againstCount,
        abstain_count: p.abstainCount,
        attending_count: p.attendingCount,
        eligible_count: p.eligibleCount,
      });
      return out;

    case 'DecisionRecorded':
      out.decisions.push({
        decision_id: p.decisionId,
        meeting_id: p.meetingId,
        proposal_id: p.proposalId,
        vote_id: p.voteId,
        committee_id: p.committeeId,
        outcome: p.outcome,
        rule_set_id: p.ruleSetId,
        rule_set_version: p.ruleSetVersion,
        rule_set_fingerprint: p.ruleSetFingerprint,
        proposal_revision: p.proposalRevision,
        tally_json: canonicalJson(p.tally),
        recorded_at: p.recordedAt ?? at,
      });
      // Proposal 进入 decided
      out.proposals.push({
        proposal_id: p.proposalId,
        status: 'decided',
        updated_at: at,
      });
      return out;

    case 'MeetingMinutesDrafted':
      out.minutes.push({
        minutes_id: p.minutesId,
        meeting_id: p.meetingId,
        version: p.version,
        content: p.content,
        content_hash: p.contentHash,
        referenced_event_ids_json: canonicalJson(p.referencedEventIds ?? []),
        decision_ids_json: canonicalJson(p.decisionIds ?? []),
        agenda_id: p.agendaId ?? null,
        agenda_item_ids_json: canonicalJson(p.agendaItemIds ?? []),
        proposal_ids_json: canonicalJson(p.proposalIds ?? []),
        resolution_ids_json: canonicalJson(p.resolutionIds ?? []),
        supersedes_minutes_id: p.supersedesMinutesId ?? null,
        status: 'draft',
        created_by: p.createdBy,
        created_at: at,
        approved_by: null,
        approved_at: null,
      });
      return out;

    case 'MeetingMinutesApproved':
      out.minutes.push({
        minutes_id: p.minutesId,
        meeting_id: p.meetingId,
        status: 'approved',
        approved_by: p.approvedBy,
        approved_at: p.approvedAt ?? at,
      });
      return out;

    // ---- POC-13：Agenda / AgendaItem / Resolution ----
    case 'AgendaCreated':
      out.agendas.push({
        agenda_id: p.agendaId, meeting_id: p.meetingId, committee_id: p.committeeId,
        revision: p.revision, status: p.status, content_hash: p.contentHash,
        supersedes_agenda_id: p.supersedesAgendaId ?? null,
        created_by: p.createdBy ?? null,
        frozen_at: null, created_at: at, updated_at: at,
      });
      return out;

    case 'AgendaItemAdded':
      out.agendaItems.push({
        agenda_item_id: p.agendaItemId, agenda_id: p.agendaId, sequence: p.sequence,
        title: p.title, description: p.description ?? null, item_type: p.itemType,
        proposal_id: p.proposalId ?? null, status: 'active', created_at: at,
      });
      return out;

    case 'AgendaItemReordered':
      for (let i = 0; i < p.order.length; i += 1) {
        out.agendaItems.push({ agenda_item_id: p.order[i], agenda_id: p.agendaId, sequence: i + 1 });
      }
      return out;

    case 'AgendaFrozen':
      out.agendas.push({
        agenda_id: p.agendaId, status: 'frozen', content_hash: p.contentHash, frozen_at: at, updated_at: at,
      });
      return out;

    case 'AgendaAmended':
      out.agendas.push({
        agenda_id: p.agendaId, meeting_id: p.meetingId, committee_id: p.committeeId,
        revision: p.revision, status: 'draft', content_hash: p.contentHash,
        supersedes_agenda_id: p.supersedesAgendaId, frozen_at: null,
        created_by: p.createdBy ?? null, created_at: at, updated_at: at,
      });
      return out;

    case 'ResolutionIssued':
      out.resolutions.push({
        resolution_id: p.resolutionId, decision_id: p.decisionId, committee_id: p.committeeId,
        meeting_id: p.meetingId, proposal_id: p.proposalId, agenda_item_id: p.agendaItemId ?? null,
        title: p.title, body: p.body, content_hash: p.contentHash, version: p.version,
        supersedes_resolution_id: p.supersedesResolutionId ?? null, status: 'issued',
        created_by: p.createdBy ?? null, created_at: at,
      });
      return out;

    case 'ResolutionSuperseded':
      out.resolutions.push({
        resolution_id: p.resolutionId, status: 'superseded',
      });
      return out;

    default:
      throw domainError(
        ORG_ERROR.INVALID_INPUT,
        `投影不认识事件类型：${event.eventType}`,
        { eventType: event.eventType },
      );
  }
}

/**
 * 旧事件 role 兼容。
 * 异常 role 值不得静默忽略：非法类型直接报错（可审计的失败路径）。
 */
function deriveLegacyRole(event, role) {
  if (typeof role !== 'string' || role.trim() === '') {
    throw domainError(
      ORG_ERROR.REPLAY_INVARIANT_VIOLATION,
      `历史 MembershipGranted(${event.eventId}) 的 role 不是合法非空字符串：${String(role)}`,
      { eventId: event.eventId, role },
    );
  }
  const p = event.payload;
  const name = role.trim();
  // scope 判定：leadership 是常见管理类命名；其余归 member。
  // 这是兼容期的确定性规则，不引入新制度语义。
  const scope = /lead|chair|head|president|admin|secretary/i.test(name) ? 'leadership' : 'member';
  if (!ROLE_SCOPES.includes(scope)) {
    throw domainError(ORG_ERROR.REPLAY_INVARIANT_VIOLATION, `派生 scope 非法：${scope}`, { scope });
  }

  const roleDefinitionId = deriveId('rd-legacy', p.committeeId, name);
  const roleAssignmentId = deriveId('ra-legacy', p.membershipId, roleDefinitionId);
  return {
    roleDefinition: {
      role_definition_id: roleDefinitionId,
      committee_id: p.committeeId,
      name,
      scope,
      semantic_key: null,
      defined_at: event.recordedAt,
    },
    roleAssignment: {
      role_assignment_id: roleAssignmentId,
      membership_id: p.membershipId,
      role_definition_id: roleDefinitionId,
      assigned_by: event.actorRef,
      assigned_at: event.recordedAt,
      revoked_at: null,
      status: 'active',
    },
  };
}

// ---------------------------------------------------------------------------
// 写库版
// ---------------------------------------------------------------------------

/** 把一条事件应用到 SQLite 投影表（必须在事务内调用）。 */
export function applyEventToDb(db, event) {
  const rows = deriveProjectionRows(event);

  for (const r of rows.principals) {
    db.run(
      `INSERT INTO org_projection_principal (principal_id, kind, display_name, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(principal_id) DO UPDATE SET
         kind = excluded.kind, display_name = excluded.display_name`,
      r.principal_id, r.kind, r.display_name, r.created_at,
    );
  }

  for (const r of rows.committees) {
    // 部分字段更新（如仅改 parent_id / status）用 COALESCE 保留原值
    const existing = db.get('SELECT * FROM org_projection_committee WHERE committee_id = ?', r.committee_id);
    if (existing) {
      db.run(
        `UPDATE org_projection_committee SET
           name = ?, parent_id = ?, status = ?, charter_revision_ref = ?
         WHERE committee_id = ?`,
        r.name ?? existing.name,
        r.parent_id !== undefined ? r.parent_id : existing.parent_id,
        r.status ?? existing.status,
        r.charter_revision_ref !== undefined ? r.charter_revision_ref : existing.charter_revision_ref,
        r.committee_id,
      );
    } else {
      db.run(
        `INSERT INTO org_projection_committee
           (committee_id, name, parent_id, status, charter_revision_ref, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        r.committee_id, r.name, r.parent_id ?? null, r.status ?? 'active',
        r.charter_revision_ref ?? null, r.created_at,
      );
    }
  }

  for (const r of rows.memberships) {
    const existing = db.get('SELECT * FROM org_projection_membership WHERE membership_id = ?', r.membership_id);
    if (existing) {
      db.run(
        `UPDATE org_projection_membership SET status = ?, revoked_at = ? WHERE membership_id = ?`,
        r.status ?? existing.status,
        r.revoked_at !== undefined ? r.revoked_at : existing.revoked_at,
        r.membership_id,
      );
    } else {
      db.run(
        `INSERT INTO org_projection_membership
           (membership_id, principal_id, committee_id, granted_at, revoked_at, status)
         VALUES (?, ?, ?, ?, ?, ?)`,
        r.membership_id, r.principal_id, r.committee_id, r.granted_at,
        r.revoked_at ?? null, r.status ?? 'active',
      );
    }
  }

  for (const r of rows.roleDefinitions) {
    db.run(
      `INSERT INTO org_projection_role_definition
         (role_definition_id, committee_id, name, scope, semantic_key, defined_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(role_definition_id) DO NOTHING`,
      r.role_definition_id, r.committee_id, r.name, r.scope, r.semantic_key ?? null, r.defined_at,
    );
  }

  for (const r of rows.mandates) {
    const existing = db.get('SELECT * FROM org_projection_mandate WHERE mandate_id = ?', r.mandate_id);
    if (existing) {
      db.run(
        'UPDATE org_projection_mandate SET status = ?, revoked_at = ? WHERE mandate_id = ?',
        r.status ?? existing.status,
        r.revoked_at !== undefined ? r.revoked_at : existing.revoked_at,
        r.mandate_id,
      );
    } else {
      db.run(
        `INSERT INTO org_projection_mandate
           (mandate_id, issuer_principal_id, grantee_principal_id, committee_id, membership_id,
            basis_role_assignment_id, actions_json, tool_ids_json, resource_scope_json, constraints_json,
            valid_from, expires_at, delegable, max_delegation_depth, parent_mandate_id, delegation_id,
            policy_version, status, issued_at, revoked_at, request_fingerprint, basis_decision_id, basis_resolution_id)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        r.mandate_id, r.issuer_principal_id, r.grantee_principal_id, r.committee_id, r.membership_id,
        r.basis_role_assignment_id, r.actions_json, r.tool_ids_json, r.resource_scope_json, r.constraints_json,
        r.valid_from, r.expires_at, r.delegable, r.max_delegation_depth, r.parent_mandate_id, r.delegation_id,
        r.policy_version, r.status, r.issued_at, r.revoked_at, r.request_fingerprint,
        r.basis_decision_id ?? null, r.basis_resolution_id ?? null,
      );
    }
  }

  for (const r of rows.delegations) {
    const existing = db.get('SELECT * FROM org_projection_delegation WHERE delegation_id = ?', r.delegation_id);
    if (existing) {
      db.run(
        'UPDATE org_projection_delegation SET status = ?, revoked_at = ? WHERE delegation_id = ?',
        r.status ?? existing.status,
        r.revoked_at !== undefined ? r.revoked_at : existing.revoked_at,
        r.delegation_id,
      );
    } else {
      db.run(
        `INSERT INTO org_projection_delegation
           (delegation_id, source_mandate_id, child_mandate_id, delegator_principal_id,
            delegatee_principal_id, depth, status, created_at, revoked_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
        r.delegation_id, r.source_mandate_id, r.child_mandate_id, r.delegator_principal_id,
        r.delegatee_principal_id, r.depth, r.status, r.created_at, r.revoked_at,
      );
    }
  }

  for (const r of rows.roleAssignments) {
    const existing = db.get(
      'SELECT * FROM org_projection_role_assignment WHERE role_assignment_id = ?', r.role_assignment_id,
    );
    if (existing) {
      db.run(
        `UPDATE org_projection_role_assignment SET status = ?, revoked_at = ? WHERE role_assignment_id = ?`,
        r.status ?? existing.status,
        r.revoked_at !== undefined ? r.revoked_at : existing.revoked_at,
        r.role_assignment_id,
      );
    } else {
      db.run(
        `INSERT INTO org_projection_role_assignment
           (role_assignment_id, membership_id, role_definition_id, assigned_by, assigned_at, revoked_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        r.role_assignment_id, r.membership_id, r.role_definition_id,
        r.assigned_by, r.assigned_at, r.revoked_at ?? null, r.status ?? 'active',
      );
    }
  }

  // ---- POC-05 治理投影（Db）----
  applyGovernanceRowsToDb(db, rows);
  applyOrganizationModelRowsToDb(db, rows);
}

/** POC-13：Agenda / AgendaItem / Resolution 投影写库。 */
function applyOrganizationModelRowsToDb(db, rows) {
  for (const r of rows.agendas) {
    const existing = db.get('SELECT * FROM org_projection_agenda WHERE agenda_id = ?', r.agenda_id);
    if (existing) {
      db.run(`UPDATE org_projection_agenda SET status=?, revision=?, content_hash=?, frozen_at=?, updated_at=? WHERE agenda_id=?`,
        r.status ?? existing.status, r.revision ?? existing.revision,
        r.content_hash ?? existing.content_hash,
        r.frozen_at !== undefined ? r.frozen_at : existing.frozen_at,
        r.updated_at ?? atNow(existing), r.agenda_id);
    } else {
      db.run(`INSERT INTO org_projection_agenda
        (agenda_id, meeting_id, committee_id, revision, status, content_hash, supersedes_agenda_id, frozen_at, created_by, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        r.agenda_id, r.meeting_id, r.committee_id, r.revision, r.status, r.content_hash,
        r.supersedes_agenda_id ?? null, r.frozen_at ?? null, r.created_by ?? null, r.created_at, r.updated_at);
    }
  }
  for (const r of rows.agendaItems) {
    const existing = db.get('SELECT * FROM org_projection_agenda_item WHERE agenda_item_id = ?', r.agenda_item_id);
    if (existing) {
      const seq = r.sequence ?? existing.sequence;
      // 重排时避免 UNIQUE(agenda_id, sequence) 瞬时冲突：先临时移出冲突行。
      const clash = db.get('SELECT agenda_item_id FROM org_projection_agenda_item WHERE agenda_id=? AND sequence=?', existing.agenda_id, seq);
      if (clash && clash.agenda_item_id !== existing.agenda_item_id) {
        db.run('UPDATE org_projection_agenda_item SET sequence = -1 WHERE agenda_item_id = ?', clash.agenda_item_id);
      }
      db.run('UPDATE org_projection_agenda_item SET agenda_id=?, sequence=?, status=? WHERE agenda_item_id=?',
        r.agenda_id ?? existing.agenda_id, seq, r.status ?? existing.status, r.agenda_item_id);
      if (clash && clash.agenda_item_id !== existing.agenda_item_id) {
        db.run('UPDATE org_projection_agenda_item SET sequence=? WHERE agenda_item_id=?', existing.sequence, clash.agenda_item_id);
      }
    } else {
      db.run(`INSERT INTO org_projection_agenda_item
        (agenda_item_id, agenda_id, sequence, title, description, item_type, proposal_id, status, created_at)
        VALUES (?,?,?,?,?,?,?,?,?)`,
        r.agenda_item_id, r.agenda_id, r.sequence, r.title, r.description ?? null,
        r.item_type, r.proposal_id ?? null, r.status ?? 'active', r.created_at);
    }
  }
  for (const r of rows.resolutions) {
    if (r.supersedes_resolution_id) {
      db.run("UPDATE org_projection_resolution SET status = 'superseded' WHERE resolution_id = ?", r.supersedes_resolution_id);
    }
    const existing = db.get('SELECT * FROM org_projection_resolution WHERE resolution_id = ?', r.resolution_id);
    if (existing) {
      db.run('UPDATE org_projection_resolution SET status=?, supersedes_resolution_id=? WHERE resolution_id=?',
        r.status ?? existing.status, r.supersedes_resolution_id ?? existing.supersedes_resolution_id, r.resolution_id);
    } else {
      db.run(`INSERT INTO org_projection_resolution
        (resolution_id, decision_id, committee_id, meeting_id, proposal_id, agenda_item_id,
         title, body, content_hash, version, supersedes_resolution_id, status, created_by, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        r.resolution_id, r.decision_id, r.committee_id, r.meeting_id, r.proposal_id,
        r.agenda_item_id ?? null, r.title, r.body, r.content_hash, r.version,
        r.supersedes_resolution_id ?? null, r.status ?? 'issued', r.created_by ?? null, r.created_at);
    }
  }
}
function atNow(existing) { return existing.updated_at ?? existing.created_at ?? ''; }

// ---------------------------------------------------------------------------
// 内存版（一致性自检用）
// ---------------------------------------------------------------------------

export function createMemoryProjection() {
  return {
    principals: new Map(),
    committees: new Map(),
    memberships: new Map(),
    roleDefinitions: new Map(),
    roleAssignments: new Map(),
    mandates: new Map(),
    delegations: new Map(),
    // POC-05
    meetings: new Map(),
    attendances: new Map(),
    proposals: new Map(),
    votes: new Map(),
    ballots: new Map(),
    decisions: new Map(),
    minutes: new Map(),
    // POC-13
    agendas: new Map(),
    agendaItems: new Map(),
    resolutions: new Map(),
  };
}

/** 把一条事件应用到内存投影（与写库版语义一致）。 */
export function applyEventToMemory(state, event) {
  const rows = deriveProjectionRows(event);

  for (const r of rows.principals) state.principals.set(r.principal_id, { ...r });
  for (const r of rows.committees) {
    const existing = state.committees.get(r.committee_id);
    if (existing) {
      state.committees.set(r.committee_id, {
        ...existing,
        name: r.name ?? existing.name,
        parent_id: r.parent_id !== undefined ? r.parent_id : existing.parent_id,
        status: r.status ?? existing.status,
        charter_revision_ref: r.charter_revision_ref !== undefined
          ? r.charter_revision_ref : existing.charter_revision_ref,
      });
    } else {
      state.committees.set(r.committee_id, {
        committee_id: r.committee_id,
        name: r.name,
        parent_id: r.parent_id ?? null,
        status: r.status ?? 'active',
        charter_revision_ref: r.charter_revision_ref ?? null,
        created_at: r.created_at,
      });
    }
  }
  for (const r of rows.memberships) {
    const existing = state.memberships.get(r.membership_id);
    if (existing) {
      state.memberships.set(r.membership_id, {
        ...existing,
        status: r.status ?? existing.status,
        revoked_at: r.revoked_at !== undefined ? r.revoked_at : existing.revoked_at,
      });
    } else {
      state.memberships.set(r.membership_id, {
        membership_id: r.membership_id,
        principal_id: r.principal_id,
        committee_id: r.committee_id,
        granted_at: r.granted_at,
        revoked_at: r.revoked_at ?? null,
        status: r.status ?? 'active',
      });
    }
  }
  for (const r of rows.roleDefinitions) {
    if (!state.roleDefinitions.has(r.role_definition_id)) {
      state.roleDefinitions.set(r.role_definition_id, { ...r });
    }
  }
  for (const r of rows.mandates) {
    const existing = state.mandates.get(r.mandate_id);
    if (existing) {
      state.mandates.set(r.mandate_id, {
        ...existing,
        status: r.status ?? existing.status,
        revoked_at: r.revoked_at !== undefined ? r.revoked_at : existing.revoked_at,
      });
    } else {
      state.mandates.set(r.mandate_id, { ...r });
    }
  }
  for (const r of rows.delegations) {
    const existing = state.delegations.get(r.delegation_id);
    if (existing) {
      state.delegations.set(r.delegation_id, {
        ...existing,
        status: r.status ?? existing.status,
        revoked_at: r.revoked_at !== undefined ? r.revoked_at : existing.revoked_at,
      });
    } else {
      state.delegations.set(r.delegation_id, { ...r });
    }
  }

  for (const r of rows.roleAssignments) {
    const existing = state.roleAssignments.get(r.role_assignment_id);
    if (existing) {
      state.roleAssignments.set(r.role_assignment_id, {
        ...existing,
        status: r.status ?? existing.status,
        revoked_at: r.revoked_at !== undefined ? r.revoked_at : existing.revoked_at,
      });
    } else {
      state.roleAssignments.set(r.role_assignment_id, {
        role_assignment_id: r.role_assignment_id,
        membership_id: r.membership_id,
        role_definition_id: r.role_definition_id,
        assigned_by: r.assigned_by,
        assigned_at: r.assigned_at,
        revoked_at: r.revoked_at ?? null,
        status: r.status ?? 'active',
      });
    }
  }

  // ---- POC-05 治理投影（Memory）----
  applyGovernanceRowsToMemory(state, rows);
  applyOrganizationModelRowsToMemory(state, rows);
}

/** POC-13：Agenda / AgendaItem / Resolution 内存投影。 */
function applyOrganizationModelRowsToMemory(state, rows) {
  for (const r of rows.agendas) {
    const existing = state.agendas.get(r.agenda_id);
    state.agendas.set(r.agenda_id, existing
      ? { ...existing, ...r, frozen_at: r.frozen_at !== undefined ? r.frozen_at : existing.frozen_at }
      : { ...r });
  }
  for (const r of rows.agendaItems) {
    const existing = state.agendaItems.get(r.agenda_item_id);
    state.agendaItems.set(r.agenda_item_id, existing ? { ...existing, ...r } : { ...r });
  }
  for (const r of rows.resolutions) {
    if (r.supersedes_resolution_id) {
      const prev = state.resolutions.get(r.supersedes_resolution_id);
      if (prev) state.resolutions.set(prev.resolution_id, { ...prev, status: 'superseded' });
    }
    const existing = state.resolutions.get(r.resolution_id);
    state.resolutions.set(r.resolution_id, existing ? { ...existing, ...r } : { ...r });
  }
}

/** 把内存投影转成与 SQLite 查询结果同形的数组（排序一致）。 */
export function memoryProjectionToRows(state) {
  const byKey = (key) => (a, b) => String(a[key]).localeCompare(String(b[key]));
  return {
    principals: [...state.principals.values()].sort(byKey('principal_id')),
    committees: [...state.committees.values()].sort(byKey('committee_id')),
    memberships: [...state.memberships.values()].sort(byKey('membership_id')),
    roleDefinitions: [...state.roleDefinitions.values()].sort(byKey('role_definition_id')),
    roleAssignments: [...state.roleAssignments.values()].sort(byKey('role_assignment_id')),
    mandates: [...state.mandates.values()].sort(byKey('mandate_id')),
    delegations: [...state.delegations.values()].sort(byKey('delegation_id')),
    // POC-05 治理投影：键顺序必须与 readProjection 的 SQL ORDER BY 一致
    meetings: [...state.meetings.values()].sort(byKey('meeting_id')),
    attendances: [...state.attendances.values()]
      .sort((a, b) => a.meeting_id.localeCompare(b.meeting_id) || a.membership_id.localeCompare(b.membership_id)),
    proposals: [...state.proposals.values()].sort(byKey('proposal_id')),
    votes: [...state.votes.values()].sort(byKey('vote_id')),
    ballots: [...state.ballots.values()]
      .sort((a, b) => a.vote_id.localeCompare(b.vote_id) || a.membership_id.localeCompare(b.membership_id)),
    decisions: [...state.decisions.values()].sort(byKey('decision_id')),
    minutes: [...state.minutes.values()].sort(byKey('minutes_id')),
    agendas: [...state.agendas.values()].sort(byKey('agenda_id')),
    agendaItems: [...state.agendaItems.values()].sort((a, b) => a.agenda_id.localeCompare(b.agenda_id) || a.sequence - b.sequence || a.agenda_item_id.localeCompare(b.agenda_item_id)),
    resolutions: [...state.resolutions.values()].sort(byKey('resolution_id')),
  };
}

// ---------------------------------------------------------------------------
// POC-05 治理投影应用（Db 与 Memory 共用 deriveProjectionRows 的输出）
// ---------------------------------------------------------------------------

/** 把治理行写入数据库投影。 */
function applyGovernanceRowsToDb(db, rows) {
  for (const r of rows.meetings) {
    const existing = db.get('SELECT * FROM org_projection_meeting WHERE meeting_id = ?', r.meeting_id);
    if (existing) {
      db.run(
        `UPDATE org_projection_meeting SET
           title = ?, description = ?, scheduled_at = ?, opened_at = ?, closed_at = ?,
           status = ?, rule_set_id = ?, rule_set_version = ?, rule_set_fingerprint = ?,
           electorate_json = ?, electorate_snapshot_hash = ?, cancelled_at = ?,
           agenda_id = ?, agenda_content_hash = ?
         WHERE meeting_id = ?`,
        r.title ?? existing.title,
        r.description ?? existing.description,
        r.scheduled_at !== undefined ? r.scheduled_at : existing.scheduled_at,
        r.opened_at !== undefined ? r.opened_at : existing.opened_at,
        r.closed_at !== undefined ? r.closed_at : existing.closed_at,
        r.status ?? existing.status,
        r.rule_set_id ?? existing.rule_set_id,
        r.rule_set_version ?? existing.rule_set_version,
        r.rule_set_fingerprint ?? existing.rule_set_fingerprint,
        r.electorate_json ?? existing.electorate_json,
        r.electorate_snapshot_hash !== undefined ? r.electorate_snapshot_hash : existing.electorate_snapshot_hash,
        r.cancelled_at !== undefined ? r.cancelled_at : existing.cancelled_at,
        r.agenda_id !== undefined ? r.agenda_id : existing.agenda_id,
        r.agenda_content_hash !== undefined ? r.agenda_content_hash : existing.agenda_content_hash,
        r.meeting_id,
      );
    } else {
      db.run(
        `INSERT INTO org_projection_meeting
           (meeting_id, committee_id, title, description, scheduled_at, opened_at, closed_at,
            status, rule_set_id, rule_set_version, rule_set_fingerprint, electorate_json,
            electorate_snapshot_hash, created_by, created_at, cancelled_at, agenda_id, agenda_content_hash)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        r.meeting_id, r.committee_id, r.title, r.description ?? '', r.scheduled_at ?? null,
        r.opened_at ?? null, r.closed_at ?? null, r.status ?? 'scheduled',
        r.rule_set_id, r.rule_set_version, r.rule_set_fingerprint,
        r.electorate_json ?? canonicalJson([]), r.electorate_snapshot_hash ?? null,
        r.created_by, r.created_at, r.cancelled_at ?? null,
        r.agenda_id ?? null, r.agenda_content_hash ?? null,
      );
    }
  }

  for (const r of rows.attendances) {
    db.run(
      `INSERT INTO org_projection_attendance (meeting_id, membership_id, principal_id, recorded_at)
       VALUES (?,?,?,?)
       ON CONFLICT(meeting_id, membership_id) DO NOTHING`,
      r.meeting_id, r.membership_id, r.principal_id, r.recorded_at,
    );
  }

  for (const r of rows.proposals) {
    const existing = db.get('SELECT * FROM org_projection_proposal WHERE proposal_id = ?', r.proposal_id);
    if (existing) {
      db.run(
        `UPDATE org_projection_proposal SET
           title = ?, description = ?, mandate_intent_json = ?, revision = ?, status = ?, updated_at = ?
         WHERE proposal_id = ?`,
        r.title ?? existing.title,
        r.description ?? existing.description,
        r.mandate_intent_json !== undefined ? r.mandate_intent_json : existing.mandate_intent_json,
        r.revision ?? existing.revision,
        r.status ?? existing.status,
        r.updated_at ?? existing.updated_at,
        r.proposal_id,
      );
    } else {
      db.run(
        `INSERT INTO org_projection_proposal
           (proposal_id, meeting_id, committee_id, proposer_principal_id, proposer_membership_id,
            title, description, proposal_type, mandate_intent_json, revision, status, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        r.proposal_id, r.meeting_id, r.committee_id, r.proposer_principal_id, r.proposer_membership_id,
        r.title, r.description ?? '', r.proposal_type ?? 'general',
        r.mandate_intent_json ?? null, r.revision, r.status ?? 'submitted',
        r.created_at, r.updated_at ?? r.created_at,
      );
    }
  }

  for (const r of rows.votes) {
    const existing = db.get('SELECT * FROM org_projection_vote WHERE vote_id = ?', r.vote_id);
    if (existing) {
      db.run(
        `UPDATE org_projection_vote SET
           closed_at = ?, status = ?, outcome = ?, quorum_achieved = ?,
           for_count = ?, against_count = ?, abstain_count = ?,
           attending_count = ?, eligible_count = ?, quorum_required = ?
         WHERE vote_id = ?`,
        r.closed_at !== undefined ? r.closed_at : existing.closed_at,
        r.status ?? existing.status,
        r.outcome !== undefined ? r.outcome : existing.outcome,
        r.quorum_achieved !== undefined ? r.quorum_achieved : existing.quorum_achieved,
        r.for_count !== undefined ? r.for_count : existing.for_count,
        r.against_count !== undefined ? r.against_count : existing.against_count,
        r.abstain_count !== undefined ? r.abstain_count : existing.abstain_count,
        r.attending_count !== undefined ? r.attending_count : existing.attending_count,
        r.eligible_count !== undefined ? r.eligible_count : existing.eligible_count,
        r.quorum_required !== undefined ? r.quorum_required : existing.quorum_required,
        r.vote_id,
      );
    } else {
      db.run(
        `INSERT INTO org_projection_vote
           (vote_id, meeting_id, proposal_id, committee_id, rule_set_id, rule_set_version,
            rule_set_fingerprint, opened_at, closed_at, eligible_json, attending_json,
            quorum_required, quorum_achieved, for_count, against_count, abstain_count,
            attending_count, eligible_count, outcome, status, proposal_revision)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        r.vote_id, r.meeting_id, r.proposal_id, r.committee_id, r.rule_set_id, r.rule_set_version,
        r.rule_set_fingerprint, r.opened_at, r.closed_at ?? null,
        r.eligible_json ?? canonicalJson([]), r.attending_json ?? canonicalJson([]),
        r.quorum_required, r.quorum_achieved ?? null, r.for_count ?? null, r.against_count ?? null,
        r.abstain_count ?? null, r.attending_count ?? null, r.eligible_count ?? null,
        r.outcome ?? null, r.status ?? 'open', r.proposal_revision,
      );
    }
  }

  for (const r of rows.ballots) {
    db.run(
      `INSERT INTO org_projection_ballot (vote_id, membership_id, principal_id, choice, cast_at)
       VALUES (?,?,?,?,?)
       ON CONFLICT(vote_id, membership_id) DO NOTHING`,
      r.vote_id, r.membership_id, r.principal_id, r.choice, r.cast_at,
    );
  }

  for (const r of rows.decisions) {
    db.run(
      `INSERT INTO org_projection_decision
         (decision_id, meeting_id, proposal_id, vote_id, committee_id, outcome,
          rule_set_id, rule_set_version, rule_set_fingerprint, proposal_revision, tally_json, recorded_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(decision_id) DO NOTHING`,
      r.decision_id, r.meeting_id, r.proposal_id, r.vote_id, r.committee_id, r.outcome,
      r.rule_set_id, r.rule_set_version, r.rule_set_fingerprint, r.proposal_revision,
      r.tally_json, r.recorded_at,
    );
  }

  for (const r of rows.minutes) {
    const existing = db.get('SELECT * FROM org_projection_minutes WHERE minutes_id = ?', r.minutes_id);
    if (existing) {
      db.run(
        `UPDATE org_projection_minutes SET status = ?, approved_by = ?, approved_at = ? WHERE minutes_id = ?`,
        r.status ?? existing.status,
        r.approved_by !== undefined ? r.approved_by : existing.approved_by,
        r.approved_at !== undefined ? r.approved_at : existing.approved_at,
        r.minutes_id,
      );
    } else {
      db.run(
        `INSERT INTO org_projection_minutes
           (minutes_id, meeting_id, version, content, content_hash, referenced_event_ids_json,
            decision_ids_json, agenda_id, agenda_item_ids_json, proposal_ids_json, resolution_ids_json,
            supersedes_minutes_id, status, created_by, created_at, approved_by, approved_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        r.minutes_id, r.meeting_id, r.version, r.content, r.content_hash,
        r.referenced_event_ids_json ?? canonicalJson([]), r.decision_ids_json ?? canonicalJson([]),
        r.agenda_id ?? null, r.agenda_item_ids_json ?? canonicalJson([]),
        r.proposal_ids_json ?? canonicalJson([]), r.resolution_ids_json ?? canonicalJson([]),
        r.supersedes_minutes_id ?? null, r.status ?? 'draft', r.created_by, r.created_at,
        r.approved_by ?? null, r.approved_at ?? null,
      );
    }
  }
}

/** 把治理行写入内存投影（与 Db 版语义一致）。 */
function applyGovernanceRowsToMemory(state, rows) {
  const merge = (map, key, row) => {
    const existing = map.get(key);
    if (!existing) { map.set(key, { ...row }); return; }
    const merged = { ...existing };
    for (const [k, v] of Object.entries(row)) {
      if (v !== undefined) merged[k] = v;
    }
    map.set(key, merged);
  };

  for (const r of rows.meetings) merge(state.meetings, r.meeting_id, r);
  for (const r of rows.attendances) {
    if (!state.attendances.has(`${r.meeting_id}|${r.membership_id}`)) {
      state.attendances.set(`${r.meeting_id}|${r.membership_id}`, { ...r });
    }
  }
  for (const r of rows.proposals) merge(state.proposals, r.proposal_id, r);
  for (const r of rows.votes) merge(state.votes, r.vote_id, r);
  for (const r of rows.ballots) {
    const key = `${r.vote_id}|${r.membership_id}`;
    if (!state.ballots.has(key)) state.ballots.set(key, { ...r });
  }
  for (const r of rows.decisions) {
    if (!state.decisions.has(r.decision_id)) state.decisions.set(r.decision_id, { ...r });
  }
  for (const r of rows.minutes) merge(state.minutes, r.minutes_id, r);
}
