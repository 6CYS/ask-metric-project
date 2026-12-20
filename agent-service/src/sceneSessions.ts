import { randomUUID, timingSafeEqual } from "node:crypto";

/** 仅向通过服务鉴权的内部路由开放。用户身份仍由后端逐次校验。 */
export function verifiedScene(code: string, key: string | undefined, expected: string | undefined) {
  if (!expected || !key || !/^[a-z][a-z0-9-]{0,31}$/.test(code)) return false;
  const value = Buffer.from(key);
  const required = Buffer.from(expected);
  return value.length === required.length && timingSafeEqual(value, required);
}

// 编号在创建时确定，数据库和 JSONL 的首条记录就带所属场景，无需依赖本机映射表。
export function newSceneSessionId(scene: string): string {
  return `scn_${scene}_${randomUUID().replaceAll("-", "")}`;
}

export function sessionInScene(id: string, scene?: string): boolean {
  if (!scene) return !/^scn_/i.test(id);
  return id.startsWith(`scn_${scene}_`) && /^[a-f0-9]{32}$/.test(id.slice(scene.length + 5));
}
