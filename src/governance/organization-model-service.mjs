// POC-13：Agenda / AgendaItem / Resolution 组织实体化领域服务。
// 所有事实沿用 Org Event Store 单流；不新建第二套组织事实源。
import crypto from 'node:crypto';
import { canonicalJson } from '../persistence/canonical-json.mjs';
import { govError, GOV_ERROR } from './governance-errors.mjs';

const ITEM_TYPES = new Set(['report', 'discussion', 'deliberation', 'vote']);
function sha(text) { return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex'); }
function newId(prefix) { return `${prefix}-${crypto.randomBytes(8).toString('hex')}`; }
export function agendaContentHash(items) {
  return sha(canonicalJson(items.map((x) => ({
    agendaItemId: x.agenda_item_id, sequence: x.sequence, title: x.title,
    description: x.description ?? null, itemType: x.item_type, proposalId: x.proposal_id ?? null,
  })).sort((a, b) => a.sequence - b.sequence)));
}

export function createOrganizationModelService({ store, assertActorContext = null }) {
  function actorOf(actorContext) {
    if (typeof assertActorContext === 'function') {
      try { assertActorContext(actorContext); }
      catch (error) {
        throw govError(GOV_ERROR.INVALID_INPUT, `议程/决议写入需要可信 ActorContext：${error?.code ?? error?.message ?? error}`);
      }
    }
    const principalId = actorContext?.principalId;
    if (typeof principalId !== 'string' || principalId.trim() === '') {
      throw govError(GOV_ERROR.INVALID_INPUT, '议程/决议写入需要非空 principalId');
    }
    return `principal:${principalId}`;
  }
  function appendOne(eventType, payload, { actorRef, expectedRevision, idempotencyKey = null }) {
    const result = store.appendEvents([{
      eventType, payload, actorRef, expectedRevision,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    }]);
    return result.events[0];
  }

  function requireMeeting(snapshot, meetingId) {
    const m = snapshot.meetings.find((x) => x.meeting_id === meetingId);
    if (!m) throw govError(GOV_ERROR.MEETING_NOT_FOUND, `会议不存在：${meetingId}`, { meetingId });
    return m;
  }
  function requireAgenda(snapshot, agendaId) {
    const a = snapshot.agendas.find((x) => x.agenda_id === agendaId);
    if (!a) throw govError(GOV_ERROR.INVALID_INPUT, `议程不存在：${agendaId}`, { agendaId });
    return a;
  }
  function assertScheduledMeeting(meeting) {
    if (meeting.status !== 'scheduled') {
      throw govError(GOV_ERROR.MEETING_INVALID_STATE, `会议状态 ${meeting.status} 不允许创建初始议程`, { meetingId: meeting.meeting_id });
    }
  }
  // POC-13：会议开启后旧议程快照保持 frozen 不可改；
  // 补充版本（draft）可在会议 open 期间继续编辑并冻结。
  function assertWritableMeeting(meeting) {
    if (meeting.status !== 'scheduled' && meeting.status !== 'open') {
      throw govError(GOV_ERROR.MEETING_INVALID_STATE, `会议状态 ${meeting.status} 不允许修改议程`, { meetingId: meeting.meeting_id });
    }
  }

  function createAgenda({ actorContext, meetingId, agendaId = newId('agenda'), revision = 1, supersedesAgendaId = null }) {
    const actorRef = actorOf(actorContext);
    const snapshot = store.readSnapshot();
    const meeting = requireMeeting(snapshot, meetingId);
    assertScheduledMeeting(meeting);
    if (snapshot.agendas.some((a) => a.meeting_id === meetingId && a.revision === revision)) {
      throw govError(GOV_ERROR.INVALID_INPUT, `议程版本已存在：${meetingId}@${revision}`);
    }
    if (supersedesAgendaId) {
      const prev = requireAgenda(snapshot, supersedesAgendaId);
      if (prev.meeting_id !== meetingId) throw govError(GOV_ERROR.CROSS_COMMITTEE_REFERENCE, '被替代议程不属于该会议');
    }
    const payload = {
      agendaId, meetingId, committeeId: meeting.committee_id,
      revision, status: 'draft', contentHash: sha(canonicalJson({ agendaId, meetingId, revision, items: [] })),
      createdBy: actorRef,
      ...(supersedesAgendaId ? { supersedesAgendaId } : {}),
    };
    const event = appendOne('AgendaCreated', payload, {
      actorRef, expectedRevision: snapshot.revision,
      idempotencyKey: `agenda-created:${agendaId}`,
    });
    return { agendaId, event };
  }

  function addAgendaItem({ actorContext, agendaId, agendaItemId = newId('agitem'), title, description = null, itemType = 'discussion', proposalId = null, sequence = null }) {
    const actorRef = actorOf(actorContext);
    const snapshot = store.readSnapshot();
    const agenda = requireAgenda(snapshot, agendaId);
    const meeting = requireMeeting(snapshot, agenda.meeting_id);
    assertWritableMeeting(meeting);
    if (agenda.status !== 'draft') throw govError(GOV_ERROR.INVALID_INPUT, '已冻结议程不可修改');
    if (!ITEM_TYPES.has(itemType)) throw govError(GOV_ERROR.INVALID_INPUT, `非法议程项类型：${itemType}`);
    if (proposalId) {
      const proposal = snapshot.proposals.find((p) => p.proposal_id === proposalId);
      if (!proposal) throw govError(GOV_ERROR.INVALID_INPUT, `提案不存在：${proposalId}`);
      if (proposal.meeting_id !== meeting.meeting_id || proposal.committee_id !== meeting.committee_id) {
        throw govError(GOV_ERROR.CROSS_COMMITTEE_REFERENCE, '议程项不得引用其他会议或委员会的 Proposal');
      }
    }
    const items = snapshot.agendaItems.filter((i) => i.agenda_id === agendaId);
    const seq = sequence ?? items.length + 1;
    if (items.some((i) => i.sequence === seq)) throw govError(GOV_ERROR.INVALID_INPUT, `议程顺序冲突：${seq}`);
    const event = appendOne('AgendaItemAdded', {
      agendaId, agendaItemId, sequence: seq, title, description, itemType,
      ...(proposalId ? { proposalId } : {}),
    }, {
      actorRef, expectedRevision: snapshot.revision,
      idempotencyKey: `agenda-item-added:${agendaItemId}`,
    });
    return { agendaItemId, event };
  }

  function reorderAgendaItems({ actorContext, agendaId, order }) {
    const actorRef = actorOf(actorContext);
    const snapshot = store.readSnapshot();
    const agenda = requireAgenda(snapshot, agendaId);
    assertWritableMeeting(requireMeeting(snapshot, agenda.meeting_id));
    if (agenda.status !== 'draft') throw govError(GOV_ERROR.INVALID_INPUT, '已冻结议程不可修改');
    const items = snapshot.agendaItems.filter((i) => i.agenda_id === agendaId);
    if (!Array.isArray(order) || order.length !== items.length || new Set(order).size !== items.length) {
      throw govError(GOV_ERROR.INVALID_INPUT, '议程排序必须覆盖全部议题且无重复');
    }
    if (items.some((i) => !order.includes(i.agenda_item_id))) {
      throw govError(GOV_ERROR.INVALID_INPUT, '议程排序包含不属于该议程的条目');
    }
    const event = appendOne('AgendaItemReordered', { agendaId, order: [...order] }, {
      actorRef, expectedRevision: snapshot.revision,
    });
    return { agendaId, event };
  }

  function freezeAgenda({ actorContext, agendaId }) {
    const actorRef = actorOf(actorContext);
    const snapshot = store.readSnapshot();
    const agenda = requireAgenda(snapshot, agendaId);
    const meeting = requireMeeting(snapshot, agenda.meeting_id);
    assertWritableMeeting(meeting);
    if (agenda.status !== 'draft') throw govError(GOV_ERROR.INVALID_INPUT, '议程已冻结或已替代');
    const items = snapshot.agendaItems.filter((i) => i.agenda_id === agendaId).sort((a, b) => a.sequence - b.sequence);
    const contentHash = agendaContentHash(items);
    const event = appendOne('AgendaFrozen', { agendaId, meetingId: meeting.meeting_id, contentHash }, {
      actorRef, expectedRevision: snapshot.revision,
      idempotencyKey: `agenda-frozen:${agendaId}`,
    });
    return { agendaId, contentHash, event };
  }

  function amendAgenda({ actorContext, meetingId, supersedesAgendaId, agendaId = newId('agenda') }) {
    const actorRef = actorOf(actorContext);
    const snapshot = store.readSnapshot();
    const meeting = requireMeeting(snapshot, meetingId);
    const prev = requireAgenda(snapshot, supersedesAgendaId);
    if (prev.meeting_id !== meetingId) throw govError(GOV_ERROR.CROSS_COMMITTEE_REFERENCE, '补充议程不属于该会议');
    if (prev.status !== 'frozen') throw govError(GOV_ERROR.INVALID_INPUT, '只能对已冻结议程追加补充版本');
    if (meeting.status === 'closed' || meeting.status === 'cancelled') {
      throw govError(GOV_ERROR.MEETING_INVALID_STATE, '会议已结束，不能追加议程');
    }
    const latest = snapshot.agendas
      .filter((a) => a.meeting_id === meetingId)
      .sort((a, b) => b.revision - a.revision)[0] ?? null;
    if (!latest || latest.agenda_id !== prev.agenda_id || latest.status !== 'frozen') {
      throw govError(GOV_ERROR.INVALID_INPUT, '只能对会议最新冻结议程追加补充版本，禁止补旧版本造成分叉');
    }
    const revision = Math.max(...snapshot.agendas.filter((a) => a.meeting_id === meetingId).map((a) => a.revision)) + 1;
    const prevItems = snapshot.agendaItems.filter((i) => i.agenda_id === supersedesAgendaId).sort((a, b) => a.sequence - b.sequence);
    const copied = prevItems.map((i) => ({
      agendaItemId: newId('agitem'), sequence: i.sequence, title: i.title,
      description: i.description ?? null, itemType: i.item_type, proposalId: i.proposal_id ?? null,
    }));
    const contentHash = agendaContentHash(copied.map((x) => ({
      agenda_item_id: x.agendaItemId, sequence: x.sequence, title: x.title,
      description: x.description, item_type: x.itemType, proposal_id: x.proposalId,
    })));
    const inputs = [
      {
        eventType: 'AgendaAmended',
        payload: { agendaId, meetingId, committeeId: meeting.committee_id, supersedesAgendaId, revision, contentHash, createdBy: actorRef },
        actorRef, expectedRevision: snapshot.revision,
        idempotencyKey: `agenda-amended:${agendaId}`,
      },
      ...copied.map((it) => ({
        eventType: 'AgendaItemAdded',
        payload: {
          agendaId, agendaItemId: it.agendaItemId, sequence: it.sequence, title: it.title,
          description: it.description, itemType: it.itemType,
          ...(it.proposalId ? { proposalId: it.proposalId } : {}),
        },
        actorRef, expectedRevision: snapshot.revision,
        idempotencyKey: `agenda-item-added:${it.agendaItemId}`,
      })),
    ];
    const result = store.appendEvents(inputs);
    return { agendaId, revision, contentHash, event: result.events[0] };
  }

  function getAgendaView(meetingId) {
    const snapshot = store.readSnapshot();
    const agendas = snapshot.agendas.filter((a) => a.meeting_id === meetingId).sort((a, b) => a.revision - b.revision);
    return {
      meetingId,
      legacyNoAgenda: agendas.length === 0,
      agendas: agendas.map((a) => ({
        agendaId: a.agenda_id, meetingId: a.meeting_id, committeeId: a.committee_id,
        revision: a.revision, status: a.status, contentHash: a.content_hash,
        supersedesAgendaId: a.supersedes_agenda_id ?? null, frozenAt: a.frozen_at ?? null,
        items: snapshot.agendaItems.filter((i) => i.agenda_id === a.agenda_id)
          .sort((x, y) => x.sequence - y.sequence)
          .map((i) => ({
            agendaItemId: i.agenda_item_id, sequence: i.sequence, title: i.title,
            description: i.description ?? null, itemType: i.item_type, proposalId: i.proposal_id ?? null,
          })),
      })),
    };
  }

  function issueResolution({
    actorContext, decisionId, title, body, resolutionId = newId('res'), agendaItemId = null,
    supersedesResolutionId = null,
  }) {
    const actorRef = actorOf(actorContext);
    const snapshot = store.readSnapshot();
    const decision = snapshot.decisions.find((d) => d.decision_id === decisionId);
    if (!decision) throw govError(GOV_ERROR.DECISION_NOT_FOUND, `Decision 不存在：${decisionId}`);
    if (decision.outcome !== 'adopted') {
      throw govError(GOV_ERROR.DECISION_NOT_ADOPTED, `只有 adopted Decision 可签发正式 Resolution：${decision.outcome}`, { decisionId });
    }
    const existingResolutions = snapshot.resolutions.filter((r) => r.decision_id === decisionId);
    const meeting = requireMeeting(snapshot, decision.meeting_id);
    if (decision.committee_id !== meeting.committee_id) {
      throw govError(GOV_ERROR.COMMITTEE_SCOPE_MISMATCH, 'Decision 与 Meeting 委员会不一致');
    }
    const proposal = snapshot.proposals.find((p) => p.proposal_id === decision.proposal_id);
    if (!proposal || proposal.meeting_id !== decision.meeting_id || proposal.committee_id !== decision.committee_id) {
      throw govError(GOV_ERROR.CROSS_COMMITTEE_REFERENCE, 'Proposal 与 Decision 归属不一致');
    }
    if (agendaItemId) {
      const item = snapshot.agendaItems.find((i) => i.agenda_item_id === agendaItemId);
      const itemAgenda = item ? snapshot.agendas.find((a) => a.agenda_id === item.agenda_id) : null;
      if (!item || !itemAgenda || itemAgenda.meeting_id !== decision.meeting_id || itemAgenda.committee_id !== decision.committee_id
        || (item.proposal_id && item.proposal_id !== proposal.proposal_id)) {
        throw govError(GOV_ERROR.CROSS_COMMITTEE_REFERENCE, 'AgendaItem 与 Decision/Proposal 归属不一致');
      }
    }
    let version = 1;
    if (supersedesResolutionId) {
      const prev = existingResolutions.find((r) => r.resolution_id === supersedesResolutionId);
      if (!prev || prev.decision_id !== decisionId) {
        throw govError(GOV_ERROR.INVALID_INPUT, '被更正 Resolution 必须属于同一 Decision');
      }
      if (prev.status !== 'issued') throw govError(GOV_ERROR.INVALID_INPUT, '被更正 Resolution 已失效');
      version = prev.version + 1;
    } else if (existingResolutions.length > 0) {
      throw govError(GOV_ERROR.DECISION_ALREADY_USED, `Decision 已有正式 Resolution：${decisionId}`);
    }
    const contentHash = sha(canonicalJson({ decisionId, committeeId: decision.committee_id, meetingId: decision.meeting_id, proposalId: decision.proposal_id, title, body, version }));
    const payload = {
      resolutionId, decisionId, committeeId: decision.committee_id, meetingId: decision.meeting_id,
      proposalId: decision.proposal_id, agendaItemId, title, body, contentHash, version,
      createdBy: actorRef,
      ...(supersedesResolutionId ? { supersedesResolutionId } : {}),
    };
    const event = appendOne('ResolutionIssued', payload, {
      actorRef, expectedRevision: snapshot.revision,
      idempotencyKey: `resolution-issued:${resolutionId}`,
    });
    return { resolutionId, contentHash, version, event };
  }

  function supersedeResolution({ actorContext, resolutionId, reason }) {
    const actorRef = actorOf(actorContext);
    const snapshot = store.readSnapshot();
    const prev = snapshot.resolutions.find((r) => r.resolution_id === resolutionId);
    if (!prev) throw govError(GOV_ERROR.INVALID_INPUT, `Resolution 不存在：${resolutionId}`);
    if (prev.status !== 'issued') throw govError(GOV_ERROR.INVALID_INPUT, 'Resolution 已失效');
    const event = appendOne('ResolutionSuperseded', {
      resolutionId, reason,
    }, {
      actorRef, expectedRevision: snapshot.revision,
      idempotencyKey: `resolution-superseded:${resolutionId}`,
    });
    return { resolutionId, event };
  }

  return Object.freeze({
    createAgenda, addAgendaItem, reorderAgendaItems, freezeAgenda, amendAgenda,
    getAgendaView, issueResolution, supersedeResolution,
  });
}
