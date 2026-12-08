type ConversationDate = string | number | null | undefined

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

/** 首次提问后草稿 id 保持稳定，历史列表按正式 serverId 合并。 */
export function sameConversation(left: ConversationIdentity, right: ConversationIdentity): boolean {
  return left.id === right.id || (left.serverId !== null && left.serverId === right.serverId)
}

export function mergeConversationHistory<T extends ConversationIdentity>(
  current: readonly T[],
  incoming: readonly T[],
  activeId: string | undefined,
  sendingIds: ReadonlySet<string>,
): T[] {
  // 优先保留正在接收 SSE 的会话，其次保留当前页面已加载的消息或草稿。
  const preserved = [
    ...current.filter(item => sendingIds.has(item.id)),
    ...current.filter(item => item.id === activeId),
  ]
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
