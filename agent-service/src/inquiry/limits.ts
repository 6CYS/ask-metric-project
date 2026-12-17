export const MAX_INVESTIGATION_CALLS = 16;
// 一般追因的首答目标约 30 秒。为模型组织解释和一次局部纠错预留约 16 秒。
// 只调度已取得同基期分项的首答，不改变本轮总时限或显式拆解、贡献核算的预算。
export const CAUSE_FIRST_ANSWER_RESERVE_AT_MS = 14_000;
export const MAX_QUERY_METRICS = 100;
export const PLAN_METRIC_LIMIT = 32;
