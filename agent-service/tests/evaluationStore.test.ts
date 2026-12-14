import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { selectDataset } from "../src/evaluation/assessment.js";
import { EvaluationStore } from "../src/evaluation/store.js";

const input = {
  name: "隔离问题集",
  description: "仅测试存储边界",
  groups: [
    { id: "g1", name: "第一组", turns: [{ id: "q1", question: "第一问", expected: "核对条件" }] },
  ],
};

describe("EvaluationStore", () => {
  let root: string;
  let store: EvaluationStore;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "evaluation-store-"));
    store = new EvaluationStore(root);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("persists an owner-isolated dataset and rejects stale edits", () => {
    const saved = store.createDataset("owner-a", input);
    const reopened = new EvaluationStore(root);
    expect(reopened.getDataset("owner-a", saved.id).name).toBe("隔离问题集");
    expect(reopened.listDatasets("owner-b")).toEqual([]);
    expect(() => reopened.getDataset("owner-b", saved.id)).toThrow("问题集不存在");
    const updated = reopened.updateDataset("owner-a", saved.id, 1, { ...input, name: "新版本" });
    expect(updated.version).toBe(2);
    expect(() => reopened.updateDataset("owner-a", saved.id, 1, input)).toThrow("版本已变化");
    expect(reopened.getDataset("owner-a", saved.id).name).toBe("新版本");
    expect(readdirSync(join(root, "evaluation-v1"))).not.toContain("owner-a");
    const entries = readdirSync(join(root, "evaluation-v1"), { recursive: true });
    expect(entries.some((entry) => String(entry).endsWith(".tmp"))).toBe(false);
  });

  it("缺少用途的冻结快照必须核对旧离线声明，不能只在新建时校验", () => {
    const frozen = {
      ...input,
      id: "previous",
      version: 1,
      updated_at: "2026-01-01",
      description: "仅供隔离演练",
    };
    expect(() => selectDataset(frozen, ["q1"])).toThrow("离线");
    expect(frozen).not.toHaveProperty("execution_mode");
  });

  it("未标用途的旧离线包在分组导出后仍受保护", () => {
    const saved = store.createDataset("owner-a", {
      ...input,
      name: "高难组-题面演练",
      description: "仅供隔离演练，禁止作为实际业务数据。",
    });
    expect(saved).toMatchObject({
      execution_mode: "offline",
      groups: [{ execution_mode: "offline" }],
    });
  });

  it("用途持久化，旧客户端改名时省略字段不能取消离线限制", () => {
    const created = store.createDataset("owner-a", {
      ...input,
      execution_mode: "offline",
      groups: input.groups.map((g) => ({ ...g, execution_mode: "offline" })),
    });
    const saved = new EvaluationStore(root).getDataset("owner-a", created.id);
    expect(saved).toMatchObject({
      execution_mode: "offline",
      groups: [{ execution_mode: "offline" }],
    });
    expect(store.updateDataset("owner-a", created.id, 1, { ...input, name: "改名" })).toMatchObject(
      { execution_mode: "offline", groups: [{ execution_mode: "offline" }] },
    );
    const online = store.updateDataset("owner-a", created.id, 2, {
      ...input,
      execution_mode: "online",
    });
    expect(online).toMatchObject({
      execution_mode: "online",
      groups: [{ execution_mode: "offline" }],
    });
  });

  it("题集和会话用途拒绝不支持的枚举与空值", () => {
    for (const execution_mode of [null, false, "", "online ", "unknown"]) {
      expect(() => store.createDataset("owner-a", { ...input, execution_mode })).toThrow("用途");
      expect(() =>
        store.createDataset("owner-a", {
          ...input,
          groups: input.groups.map((g) => ({ ...g, execution_mode })),
        }),
      ).toThrow("用途");
    }
  });

  it("does not allow an API caller to escape the storage directory", () => {
    expect(() => store.getDataset("owner-a", "../../secret")).toThrow();
    expect(() => store.updateDataset("owner-a", "../secret", 1, input)).toThrow();
    expect(store.listDatasets("owner-a")).toEqual([]);
  });

  it("rejects duplicate question identities and more than 100 turns before writing", () => {
    expect(() =>
      store.createDataset("owner-a", { ...input, groups: [input.groups[0], input.groups[0]] }),
    ).toThrow();
    expect(() =>
      store.createDataset("owner-a", {
        ...input,
        groups: [
          {
            id: "g1",
            name: "组",
            turns: Array.from({ length: 101 }, (_, index) => ({
              id: `q${index}`,
              question: "问题",
              expected: "",
            })),
          },
        ],
      }),
    ).toThrow("100");
    expect(() =>
      store.createDataset("owner-a", {
        ...input,
        groups: [{ id: "g", name: "组", turns: [{ id: "q", question: " ", expected: "" }] }],
      }),
    ).toThrow();
    expect(store.listDatasets("owner-a")).toEqual([]);
  });

  it("returns independent snapshots rather than writable references", () => {
    const saved = store.createDataset("owner-a", input);
    saved.name = "篡改返回值";
    const persisted = store.getDataset("owner-a", saved.id);
    expect(persisted.name).toBe("隔离问题集");
    const owner = readdirSync(join(root, "evaluation-v1"))[0];
    expect(owner).toBeTruthy();
    const files = readdirSync(join(root, "evaluation-v1", String(owner), "datasets"));
    expect(
      JSON.parse(
        readFileSync(
          join(root, "evaluation-v1", String(owner), "datasets", String(files[0])),
          "utf8",
        ),
      ),
    ).toMatchObject({ version: 1 });
  });
});
