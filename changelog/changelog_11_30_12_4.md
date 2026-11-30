# 变更记录（2026-11-30 至 2026-12-04）

### 2026-11-28 包装路线交接

- 统一路线生成和过期复核的工序展开与估工时规则。包含估算工时的已确认路线可直接交接，模板或工艺依据实际变化时仍会判过期。
- 正常交接只构建一次路线，缺清单、缺工序或真实过期时显示实际原因。沿用原审核需求和已确认工艺。
- 以酒盒需求原文和缺工时的工艺隔离验收，覆盖盒型决策、BOM、路线、重复发送、成本读取及真实失效。398 项相关回归通过。修复在本地，尚未部署。

### 2026-11-30 仓库整理与分支流程切换

- 新增「选配」下一步开发原型：`docs/prototypes/packaging-config/`（技术确认-定制选配、技术确认-非定制选配、报价助手-选配）。
- 主目录归档：DWG 拆分工具移入 `docs/references/dwg-split-tool/`，裕同项目资料移入 `docs/references/yutong-package/`（客户资料不入库，`docs/references/` 已加入 `.gitignore`）；裕同 CPQ-POC 可行性报告归入 `docs/reports/`。
- 分支流程切换：`ytbz` 冻结为历史分叉（报价侧演示前端），开发主线改为 `master`，新功能走 `feat/*` → MR → `master`；`fix/packaging-process-preflight` 仅保留 34 旧前端 hotfix。`scripts/push_remotes.py` 改为推送当前 `feat/*`、`fix/*` 分支（`ytbz` 仍可读，不再用于开发）。
