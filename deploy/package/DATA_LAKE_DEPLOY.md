# SIT 数据湖 + GoldenDB 简化部署说明

本版只完成指标目录同步、机构目录同步、按指标码和机构码直查数据湖事实表。不处理法人范围、机构层级、上级机构、机构简称和别名自动生成。

## 数据链路

指标目录：从事实表最新快照读取最终 `indcr_no`、`orig_indcr_no` 和口径 `indcr_nm`；用 `orig_indcr_no` 关联配置表 `indcr_no`；配置名称去掉开头“机构”，再拼接口径。最终 `indcr_no` 写入 `znws.metric_terms.metric_code`，完整名称写入 `metric_name`。`metric_synonyms` 不自动修改。

机构目录：从机构表最新 `etl_date` 快照中严格按现场 SQL 的范围筛选 61 家机构：`corpt_no <= '134'`、排除 `086`，并满足 `((org_hier_code = '3' AND corpt_no <> '000') OR org_hier_code = '1')`。`corpt_no` 和 `org_hier_code` 只参与筛选，不写应用库；最终仅将 `org_no`、`org_chn_nm` 写入 `znws.org_terms.org_code`、`org_name`。已有别名保留，新机构别名为空。

业务查询：用应用目录解析出的 `org_code` 和 `metric_code` 直接过滤事实表 `org_no` 和 `indcr_no`，返回后再用 GoldenDB 目录补齐显示名称。

切换问数事实表时，在生效的数据源配置中更新 `sit_fact_table`。若新表没有独立增量列或批次排序列，在 Nacos 的 `sznsznws_backend_datasource.yaml` 中将对应的 `sit_fact_increment_field` 或 `sit_batch_order` 显式设为 `null`。使用环境文件的部署则设置 `SIT_FACT_TABLE`，并将对应项写为 `SIT_FACT_INCREMENT_FIELD=` 或 `SIT_BATCH_ORDER=`。两项可分别关闭，省略配置键会使用旧表默认值。切回时恢复原表名和原字段配置，切换后重启 Python 后端。

## 不执行 2.5

不要执行原文档 2.5 或 `0003_sit_catalog_metadata`。本版不增加 `source_org_no`、`corporation_code`、`org_hier_code`、`source_metadata` 等字段，直接使用现有应用表。如果旧 0003 已执行，不要自行回滚，先让 DBA 核对。

百分比编码按完整表名绑定。`ads_report.sil_ai_cnnctr.indcvl` 的百分比按小数存储，例如 `0.025` 展示为 `2.5%`。在 Nacos 数据源配置中维护以下映射，环境文件使用 `SIT_FACT_PERCENT_ENCODING='{"ads_report.sil_ai_cnnctr":"ratio"}'`。`ratio` 表示原值是小数比值，`percent` 表示原值已经是百分数。此规则仅用于 Inceptor 查询结构的 `indcvl` 字段和单位为百分比的指标。未配置的表沿用指标目录与已审核的指标口径。

```yaml
sit_fact_percent_encoding:
  ads_report.sil_ai_cnnctr: ratio
```

## backend.env 最小映射

先将完整数据库 URL 作为隐藏输入交给
`python -m ask_metric encrypt-config --key-file /etc/ask-metric/config-sm4.key`，再把命令输出的
`ENC[SM4:v1:...]` 写入下列配置。主密钥文件须由运行用户读取，且不得提交到 Git。

```dotenv
APP_DATABASE_DIALECT=mysql
ASK_METRIC_CONFIG_SM4_KEY_FILE=/etc/ask-metric/config-sm4.key
APP_DATABASE_URL=ENC[SM4:v1:...]
QUERY_DATABASE_DIALECT=inceptor
QUERY_DATABASE_URL=ENC[SM4:v1:...]
SIT_FACT_TABLE=ads_lake.adm_rmt_pub_gnrl_drv_indcr_tab
SIT_METRIC_CONFIG_TABLE=ads_lake.adm_rmt_pub_drv_indcr_cnfgon_infotab
SIT_ORG_TABLE=ads_lake.fdm_pub_org_inf_all
SIT_FACT_METRIC_CODE_FIELD=indcr_no
SIT_FACT_SOURCE_METRIC_CODE_FIELD=orig_indcr_no
SIT_FACT_VALUE_BASIS_FIELD=indcr_nm
SIT_FACT_ORG_CODE_FIELD=org_no
SIT_FACT_DATA_DATE_FIELD=data_dt
SIT_FACT_VALUE_FIELD=indcvl
SIT_FACT_INCREMENT_FIELD=indcvl_incrrng
SIT_FACT_BATCH_SEQUENCE_FIELD=btch_seq_no
SIT_METRIC_CONFIG_CODE_FIELD=indcr_no
SIT_METRIC_CONFIG_NAME_FIELD=indcr_nm
SIT_METRIC_CONFIG_EFFECTIVE_DATE_FIELD=eff_dt
SIT_METRIC_CONFIG_VERSION_FIELD=indcr_ver_no
SIT_METRIC_CONFIG_BATCH_FIELD=btch_seq_no
SIT_METRIC_FACT_SNAPSHOT_FIELD=etl_date
SIT_ORG_CODE_FIELD=org_no
SIT_ORG_NAME_FIELD=org_chn_nm
SIT_ORG_CORPORATION_CODE_FIELD=corpt_no
SIT_ORG_HIERARCHY_FIELD=org_hier_code
SIT_ORG_SNAPSHOT_FIELD=etl_date
SIT_ORG_CORPORATION_CODE_MAX=134
SIT_ORG_EXCLUDED_CORPORATION_CODE=086
SIT_ORG_HEAD_OFFICE_CORPORATION_CODE=000
SIT_ORG_LEGAL_ENTITY_HIER_CODE=3
SIT_ORG_HEAD_OFFICE_HIER_CODE=1
SIT_ORG_EXPECTED_COUNT=61
SIT_PARTITION_MODE=none
SIT_BATCH_ORDER="etl_date DESC, btch_seq_no DESC"
SIT_METRIC_ACTIVE_ORDER=eff_dt,indcr_ver_no,btch_seq_no
SIT_LATEST_PARTITION_LOOKBACK_DAYS=1095
```

问数日期只使用 `SIT_FACT_DATA_DATE_FIELD`（默认 `data_dt`）。`etl_date` 仅用于同一
机构、指标、数据日期存在多批记录时的版本排序，不会按用户查询日期过滤；因此
`SIT_PARTITION_MODE` 必须保持 `none`，历史兼容配置中的 `data_date` 也不会再生成
切片日期条件。

## 支行层级扩展（核实通过后启用）

默认关闭，不改动上述 61 家机构同步流程。启用前必须先在能连数据湖的环境执行
`backend-next/scripts/verify_org_hierarchy.py`（只读核实），结论为 `HIERARCHY_OK`
且建议开启后才允许配置以下开关：

```dotenv
SIT_ORG_INCLUDE_BRANCH_LEVEL=true
SIT_ORG_BRANCH_HIER_CODE=2
SIT_ORG_PARENT_FIELD=<核实确认的上级机构字段名>
```

影响：

- 机构表必须已执行迁移 `0004_org_hierarchy_and_org_code`（离线 SQL 交 DBA 审核执行），
  该迁移为 `org_terms` 增加 `parent_org_code`/`hierarchy_level`，为 `metric_values`
  补 `org_code` 列；未执行迁移就开启扩展会因缺列报错。
- 机构同步范围在现行 1/3 层级之外纳入 `org_hier_code = '2'` 的支行，并把上级机构
  编码与层级值写入 `org_terms.parent_org_code`/`hierarchy_level`；机构数校验由
  “恰好 61 家”放宽为“不少于 61 家”。`SIT_ORG_PARENT_FIELD` 为空时扩展拒绝执行。
- `org_terms` 出现层级数据后，机构层级提供方切换为真实父子关系（汇总节点“全部
  启用机构为下级”的 v1 规则同时停用），用户机构权限范围自动包含其全部启用下级；
  层级列全 NULL 时行为与现行版本完全一致。
- 支行级 `metric_values` 数据不在本扩展范围内，需按既有数据接入流程另行处理。

三张源表共用 `QUERY_DATABASE_URL`，不需要 `METRIC_CATALOG_DATABASE_URL` 和 `ORG_CATALOG_DATABASE_URL`。

## 后续顺序

`<release>` 替换为解压后的真实目录名，尖括号不能保留。

```bash
cd /home/appuser/<release>
/home/appuser/ask-metric-venv/bin/python -m pip install --no-index --find-links backend/wheels --upgrade ask-metric-backend-next==0.1.5
/home/appuser/ask-metric-venv/bin/python ops/intranet_deploy.py init-config --config-root /home/appuser/ask-metric-config --state-root /home/appuser/ask-metric-state --backend-port 8010
vi /home/appuser/ask-metric-config/backend.env
chmod 600 /home/appuser/ask-metric-config/backend.env
/home/appuser/ask-metric-venv/bin/python ops/intranet_deploy.py validate-config --config /home/appuser/ask-metric-config/backend.env
/home/appuser/ask-metric-venv/bin/python ops/intranet_deploy.py database-check --config /home/appuser/ask-metric-config/backend.env
/home/appuser/ask-metric-venv/bin/python ops/intranet_deploy.py catalog-mapping-check --config /home/appuser/ask-metric-config/backend.env
/home/appuser/ask-metric-venv/bin/python ops/intranet_deploy.py sync-catalogs --config /home/appuser/ask-metric-config/backend.env --catalog all --dry-run
/home/appuser/ask-metric-venv/bin/python ops/intranet_deploy.py sync-catalogs --config /home/appuser/ask-metric-config/backend.env --catalog all
```

预演需确认指标、机构 `selected_rows > 0` 且 `errors = 0`。正式同步是 upsert，不清模拟数据、不覆盖已有别名。

在 DBeaver 检查：

```sql
SELECT metric_code, metric_name, enabled FROM znws.metric_terms ORDER BY updated_at DESC LIMIT 50;
SELECT org_code, org_name, aliases, enabled FROM znws.org_terms ORDER BY updated_at DESC LIMIT 50;
```

选择一个真实 `org_code` 给当前模拟用户使用。先由 DBA 备份 `znws`，再一次性清理模拟目录：

```bash
/home/appuser/ask-metric-venv/bin/python ops/intranet_deploy.py initialize-synchronized-catalogs --config /home/appuser/ask-metric-config/backend.env --user-org-code <真实org_no> --apply --confirm INITIALIZE_SYNCHRONIZED_CATALOGS
/home/appuser/ask-metric-venv/bin/python ops/intranet_deploy.py health --host 127.0.0.1 --port 8010
```

清理命令保留 `app_users`，重绑无效用户机构码，删除模拟 `metric_values`、非本次数据湖目录及孤立指标别名。必须先备份，且不得设为定时任务。日常目录同步采用安全 upsert，不自动删除人工数据。
