// 确定性计票引擎（POC-05）。
//
// 设计原则：
// 1. **纯函数**：输入是「冻结名单 + 出席名单 + 选票列表」，输出是计票结果。
//    不读数据库、不读时钟、不改状态。
// 2. **票数只由选票事件决定**：绝不接受调用方传入的 forCount / againstCount。
// 3. **确定性**：同样的输入必然得到同样的输出，与选票顺序无关。
// 4. **fail-closed**：任何不合规输入（重复投票、非出席者投票、非法选项）都拒绝，
//    而不是「忽略掉继续算」。

import { GovernanceRuleError, VOTE_CHOICES } from './governance-rule-schema.mjs';

export const TALLY_ERROR = Object.freeze({
  DUPLICATE_BALLOT: 'GOVERNANCE_TALLY_DUPLICATE_BALLOT',
  INELIGIBLE_VOTER: 'GOVERNANCE_TALLY_INELIGIBLE_VOTER',
  NON_ATTENDING_VOTER: 'GOVERNANCE_TALLY_NON_ATTENDING_VOTER',
  INVALID_CHOICE: 'GOVERNANCE_TALLY_INVALID_CHOICE',
  UNKNOWN_METHOD: 'GOVERNANCE_TALLY_UNKNOWN_METHOD',
  INVALID_INPUT: 'GOVERNANCE_TALLY_INVALID_INPUT',
});

function tallyError(message, code, details) {
  return new GovernanceRuleError(message, { code, details });
}

/**
 * 计算法定人数门槛：严格过半。
 *
 *   floor(n / 2) + 1
 *
 * 例：1→1，2→2，3→2，4→3。
 */
export function quorumRequiredFor(electorateCount) {
  if (!Number.isInteger(electorateCount) || electorateCount < 0) {
    throw tallyError('electorateCount 必须是非负整数', TALLY_ERROR.INVALID_INPUT, { electorateCount });
  }
  return Math.floor(electorateCount / 2) + 1;
}

/**
 * 确定性计票。
 *
 * @param {object} input
 * @param {object} input.ruleSet 已校验的 RuleSet
 * @param {string[]} input.eligibleMembershipIds MeetingOpened 时冻结的选举人
 * @param {string[]} input.attendingMembershipIds 已登记出席的成员（必须 ⊆ eligible）
 * @param {Array<{membershipId: string, choice: string}>} input.ballots 已记录的选票
 * @returns {{outcome, quorumRequired, quorumAchieved, forCount, againstCount, abstainCount,
 *            attendingCount, eligibleCount, totalBallots, denominator, tie}}
 */
export function tallyVote({ ruleSet, eligibleMembershipIds, attendingMembershipIds, ballots }) {
  if (!ruleSet || typeof ruleSet !== 'object') {
    throw tallyError('tallyVote 需要 ruleSet', TALLY_ERROR.INVALID_INPUT);
  }
  if (ruleSet.tallyMethod !== 'simple-majority') {
    throw tallyError(
      `不支持的计票方式：${String(ruleSet.tallyMethod)}`,
      TALLY_ERROR.UNKNOWN_METHOD, { tallyMethod: ruleSet.tallyMethod },
    );
  }
  if (ruleSet.quorumMethod !== 'strict-majority-of-electorate') {
    throw tallyError(
      `不支持的法定人数方式：${String(ruleSet.quorumMethod)}`,
      TALLY_ERROR.UNKNOWN_METHOD, { quorumMethod: ruleSet.quorumMethod },
    );
  }

  const eligible = new Set(eligibleMembershipIds ?? []);
  const attending = new Set(attendingMembershipIds ?? []);

  // 出席者必须是选举人
  for (const m of attending) {
    if (!eligible.has(m)) {
      throw tallyError(
        `出席者不在冻结选举人名单内：${m}`,
        TALLY_ERROR.INELIGIBLE_VOTER, { membershipId: m },
      );
    }
  }

  // 逐张选票校验并计数。用 Set 检测重复，保证「一人一票」。
  const seen = new Set();
  let forCount = 0;
  let againstCount = 0;
  let abstainCount = 0;

  for (const ballot of ballots ?? []) {
    const membershipId = ballot?.membershipId;
    const choice = ballot?.choice;

    if (typeof membershipId !== 'string' || membershipId === '') {
      throw tallyError('选票缺少 membershipId', TALLY_ERROR.INVALID_INPUT, { ballot });
    }
    if (!VOTE_CHOICES.includes(choice)) {
      throw tallyError(
        `非法投票选项：${JSON.stringify(choice)}`,
        TALLY_ERROR.INVALID_CHOICE, { membershipId, choice },
      );
    }
    if (!ruleSet.choices.includes(choice)) {
      throw tallyError(
        `该规则不允许选项 ${choice}`,
        TALLY_ERROR.INVALID_CHOICE, { membershipId, choice, allowed: ruleSet.choices },
      );
    }
    if (!eligible.has(membershipId)) {
      throw tallyError(
        `投票者不在冻结选举人名单内：${membershipId}`,
        TALLY_ERROR.INELIGIBLE_VOTER, { membershipId },
      );
    }
    if (!attending.has(membershipId)) {
      throw tallyError(
        `投票者没有出席记录：${membershipId}`,
        TALLY_ERROR.NON_ATTENDING_VOTER, { membershipId },
      );
    }
    if (seen.has(membershipId)) {
      throw tallyError(
        `同一成员重复投票：${membershipId}`,
        TALLY_ERROR.DUPLICATE_BALLOT, { membershipId },
      );
    }
    seen.add(membershipId);

    if (choice === 'for') forCount += 1;
    else if (choice === 'against') againstCount += 1;
    else abstainCount += 1;
  }

  const eligibleCount = eligible.size;
  const attendingCount = attending.size;
  const quorumRequired = quorumRequiredFor(eligibleCount);
  const quorumAchieved = attendingCount >= quorumRequired;

  // 弃权不计入赞成/反对分母
  const denominator = forCount + againstCount;
  const tie = denominator > 0 && forCount === againstCount;

  let outcome;
  if (!quorumAchieved) {
    outcome = 'no_quorum';
  } else if (denominator === 0) {
    // 达到法定人数但没有任何赞成/反对票（全部弃权或没人投票）→ 不通过
    outcome = 'rejected';
  } else if (forCount > againstCount) {
    outcome = 'adopted';
  } else if (tie) {
    // 平票：按规则决定。本阶段候选规则是 fail。
    outcome = ruleSet.tieBreaking === 'pass' ? 'adopted' : 'rejected';
  } else {
    outcome = 'rejected';
  }

  return Object.freeze({
    outcome,
    quorumRequired,
    quorumAchieved,
    forCount,
    againstCount,
    abstainCount,
    attendingCount,
    eligibleCount,
    totalBallots: forCount + againstCount + abstainCount,
    denominator,
    tie,
    ruleSetId: ruleSet.ruleSetId,
    ruleSetVersion: ruleSet.ruleSetVersion,
  });
}

/**
 * 从选票列表计算每个成员的投票（用于投影重建与一致性校验）。
 * 保持确定性排序，便于比较。
 */
export function ballotsByMembership(ballots) {
  const map = new Map();
  for (const b of ballots ?? []) {
    map.set(b.membershipId, b.choice);
  }
  return new Map([...map.entries()].sort((a, b) => a[0].localeCompare(b[0])));
}
