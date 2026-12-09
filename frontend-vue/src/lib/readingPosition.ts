import { nextTick } from "vue"

/** 手动更新保留主区和抽屉阅读位置；请求期间用户主动滚动或切换页面时不抢回位置。 */
export async function keepReadingPosition(
  roots: (HTMLElement | null | undefined)[],
  update: () => Promise<unknown>,
  isCurrent: () => boolean,
) {
  const nodes = new Set<HTMLElement>()
  for (const root of roots) {
    for (let node = root; node; node = node.parentElement) nodes.add(node)
  }
  const positions = [...nodes].map((node) => ({ node, top: node.scrollTop, left: node.scrollLeft }))
  let interacted = false
  const pointer = () => {
    interacted = true
  }
  const keyboard = (event: KeyboardEvent) => {
    if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key))
      pointer()
  }
  for (const node of nodes) {
    node.addEventListener("wheel", pointer, { passive: true })
    node.addEventListener("pointerdown", pointer, { passive: true })
    node.addEventListener("touchmove", pointer, { passive: true })
    node.addEventListener("keydown", keyboard)
  }
  try {
    await update()
    await nextTick()
    if (!interacted && isCurrent())
      for (const { node, top, left } of positions) {
        if (node.isConnected) {
          node.scrollTop = top
          node.scrollLeft = left
        }
      }
  } finally {
    for (const node of nodes) {
      node.removeEventListener("wheel", pointer)
      node.removeEventListener("pointerdown", pointer)
      node.removeEventListener("touchmove", pointer)
      node.removeEventListener("keydown", keyboard)
    }
  }
}
