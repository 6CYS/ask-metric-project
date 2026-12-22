"""公共分析协议与方法准入；不接受模型编写 SQL 或任意计算公式。"""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_serializer, model_validator


class AnalysisInquiry(BaseModel):
    """补查问题与待验证判断，属于规划元数据，不是机构事实。"""

    model_config = ConfigDict(extra="forbid")
    question: str = Field(min_length=1, max_length=300)
    prior_judgment: str = Field(min_length=1, max_length=500)
    basis_refs: list[str] = Field(min_length=1, max_length=8)
    expected_change: str = Field(min_length=1, max_length=500)


class Requirement(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(min_length=1, max_length=40, pattern=r"^[A-Za-z][A-Za-z0-9_-]*$")
    question: str = Field(min_length=1, max_length=8000)
    gap_reason: str | None = Field(default=None, max_length=300)
    deferred_reason: str | None = Field(default=None, min_length=1, max_length=300)


class FilterCriterion(BaseModel):
    model_config = ConfigDict(extra="forbid")
    metric_ref: str = Field(min_length=1, max_length=600)
    operator: Literal["gt", "gte", "lt", "lte"]
    value: str = Field(pattern=r"^-?[0-9]{1,30}(?:\.[0-9]{1,20})?$", max_length=52)
    unit: str = Field(min_length=1, max_length=12)
    basis: Literal["sign"] | None = None

    @model_validator(mode="after")
    def validate_sign(self):
        if self.basis == "sign" and (
            self.value != "0" or self.unit != "原值" or self.operator not in {"gt", "lt"}
        ):
            raise ValueError("方向筛选仅支持比较指标原值严格大于或小于零")
        return self

    @model_serializer(mode="wrap")
    def serialize_criterion(self, handler):
        data = handler(self)
        if self.basis is None:
            data.pop("basis", None)
        return data


class AnalysisStep(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(min_length=1, max_length=40, pattern=r"^[A-Za-z][A-Za-z0-9_-]*$")
    method: Literal["observe", "compare", "trend", "ranking", "structure", "filter"]
    metric_refs: list[str] = Field(min_length=1, max_length=12)
    answers: list[str] = Field(min_length=1, max_length=8)
    depends_on: list[str] = Field(default_factory=list, max_length=12)
    ranking_scope_step: str | None = Field(default=None, min_length=1, max_length=40)
    comparisons: list[Literal["mom", "yoy", "ytd"]] = Field(default_factory=list, max_length=3)
    rationale: str = Field(min_length=1, max_length=500)
    position: Literal["top", "bottom"] = "top"
    top_n: int = Field(default=10, ge=1, le=100)
    relation_id: str | None = Field(default=None, max_length=100)
    criteria: list[FilterCriterion] = Field(default_factory=list, max_length=12)

    @model_validator(mode="after")
    def validate_filter(self):
        if self.method == "filter":
            if not self.criteria or {c.metric_ref for c in self.criteria} != set(self.metric_refs):
                raise ValueError("筛选条件必须逐项绑定本步骤正式指标")
        elif self.criteria:
            raise ValueError("只有机构筛选步骤可声明筛选条件")
        return self

    @model_serializer(mode="wrap")
    def serialize_step(self, handler):
        data = handler(self)
        if self.ranking_scope_step is None:
            data.pop("ranking_scope_step", None)
        if not self.criteria:
            # 原有计划指纹、幂等请求及历史快照保持同一序列化内容。
            data.pop("criteria", None)
        return data


class AnalysisPlan(BaseModel):
    model_config = ConfigDict(extra="forbid")
    objective: str = Field(min_length=1, max_length=500)
    requirements: list[Requirement] = Field(min_length=1, max_length=8)
    steps: list[AnalysisStep] = Field(default_factory=list, max_length=12)
    scope_notice: str = Field(min_length=1, max_length=500)
    inquiry: AnalysisInquiry | None = None

    @model_validator(mode="after")
    def validate_graph(self):
        requirements = {item.id for item in self.requirements}
        ids = {step.id for step in self.steps}
        if len(requirements) != len(self.requirements) or len(ids) != len(self.steps):
            raise ValueError("子问题或计划节点ID重复")
        seen: dict[str, AnalysisStep] = {}
        answered: set[str] = set()
        for step in self.steps:
            if not set(step.depends_on) <= seen.keys() or not set(step.answers) <= requirements:
                raise ValueError("依赖必须指向前置节点，回答的子问题必须存在")
            if step.ranking_scope_step:
                parent = seen.get(step.ranking_scope_step)
                if (step.method not in {"filter", "observe"}
                        or step.ranking_scope_step not in step.depends_on
                        or parent is None or parent.method != "ranking"
                        or len(parent.metric_refs) != 1):
                    raise ValueError("榜内取值或筛选必须引用已声明依赖的单指标排名节点")
            if len(set(step.metric_refs)) != len(step.metric_refs):
                raise ValueError("节点指标引用重复")
            if step.method == "compare" and not step.comparisons:
                raise ValueError("比较方法必须声明比较期间")
            if step.method == "structure" and not step.relation_id:
                raise ValueError("结构分析必须引用审核后的关系")
            seen[step.id] = step
            answered.update(step.answers)
        for item in self.requirements:
            if item.deferred_reason is not None and (
                not item.deferred_reason.strip() or item.gap_reason
                or item.id in answered or not self.steps
            ):
                raise ValueError("待查问题须等待本批实际结果，不得同时标记缺数或已回答")
        if any(item.id not in answered and not item.gap_reason and not item.deferred_reason
               for item in self.requirements):
            raise ValueError("每个子问题都必须有执行步骤或明确缺口")
        if len({ref for step in self.steps for ref in step.metric_refs}) > 32:
            raise ValueError("单批分析最多32个不同指标，请先查询核心指标再按证据补查")
        return self


METHODS = {
    "version": "general-analysis-v1",
    "methods": [
        {"id": "observe", "requires": "正式指标、机构、有效值", "output": "实际值和覆盖"},
        {
            "id": "compare",
            "requires": "同一正式指标的可比时点，单位与数值编码明确",
            "output": "观测值差额；适用时的取值变化率，不能冒充期间发生额",
        },
        {
            "id": "trend",
            "requires": "明确范围；未给范围时采用已披露的最近三个月窗口",
            "output": "范围内每月最后有效观测，不插值、不补零",
        },
        {
            "id": "filter",
            "requires": "正式指标、可核实的阈值单位与授权同日机构范围",
            "output": "全部条件同时成立的机构、家数、有效覆盖与缺数",
        },
        {
            "id": "ranking",
            "requires": "获授权的机构集合、同一适用日期",
            "output": "实际集合内排名及缺数说明",
        },
        {
            "id": "structure",
            "requires": "审核后的分母与分项关系、同机构同日同单位",
            "output": "关系允许的分项占比；不自动认定互斥可加总",
        },
    ],
    "boundaries": [
        "无阈值不判断好坏或监管达标",
        "无业务证据不推断因果",
        "未知数值编码不换算百分比",
        "基础查询与复杂分析共用执行原语",
    ],
}
