import type { HistoryQuestion } from "./agentApi"

type ConversationDate = string | number | null | undefined

/** 与个人提问列表一致，按非空提问从 0 计数。相同问法也要按原轮次区分。 */
export function historyTurnMessages<T extends { role: "user" | "assistant"; content: string }>(
  messages: readonly T[],
  selected: HistoryQuestion,
): T[] {
  let turn = -1
  let start = -1
  for (const [index, message] of messages.entries()) {
    if (message.role !== "user") continue
    if (start >= 0) return messages.slice(start, index)
    if (!message.content.trim()) continue
    turn += 1
    if (turn !== selected.turn) continue
    // 列表与快照不一致时不回退到其他问题或整场会话。
    if (message.content !== selected.question) return []
    start = index
  }
  return start < 0 ? [] : messages.slice(start)
}

function parseDate(value: ConversationDate): Date | null {
  if (value === null || value === undefined || value === "") return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

export function formatConversationDate(value: ConversationDate): string {
  const date = parseDate(value)
  if (!date) return "创建时间未知"
  const pad = (part: number) => String(part).padStart(2, "0")
  return `${date.getFullYear()}年${pad(date.getMonth() + 1)}月${pad(date.getDate())}日 ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

type ConversationIdentity = { id: string; serverId: string | null }

export function isExecutionBusy(item: { running: boolean; checking?: boolean }) {
  return item.running || Boolean(item.checking)
}

/** 首次提问后草稿 id 保持稳定，历史列表按正式 serverId 合并。 */
export function sameConversation(left: ConversationIdentity, right: ConversationIdentity): boolean {
  return left.id === right.id || (left.serverId !== null && left.serverId === right.serverId)
}

export function mergeConversationHistory<T extends ConversationIdentity & { running: boolean; checking?: boolean }>(
  current: readonly T[],
  incoming: readonly T[],
  activeId: string | undefined,
  sendingIds: ReadonlySet<string>,
  atRequestStart: ReadonlySet<T>,
): T[] {
  // 面板按不可变对象更新会话。请求发出后收到的终态、新一轮及新建草稿均优先于旧列表。
  const preserved = current.filter(item => sendingIds.has(item.id) || !atRequestStart.has(item))
  const selected = current.find(item => item.id === activeId)
  if (selected && !preserved.includes(selected)) {
    const fresh = incoming.find(item => sameConversation(item, selected))
    // 活动状态变更时重新读取详情，保留首次提问前的本地标识。
    preserved.push(fresh && (fresh.running !== selected.running || selected.checking)
      ? { ...fresh, id: selected.id } : selected)
  }
  const result: T[] = []
  const seen = new Set<string>()
  for (const item of [...preserved, ...incoming]) {
    const key = item.serverId ?? item.id
    if (seen.has(key)) continue
    seen.add(key)
    result.push(item)
  }
  return result
}
