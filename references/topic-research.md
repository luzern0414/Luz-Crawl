# 从主题到可复用的检索经验

用户只需给出主题。调用 skill 的智能体负责拆解、阅读与判断；下面的 JSON 由智能体生成，无需让用户填写。脚本不自带模型，不需要额外模型 API key，不训练模型权重。此流程借鉴此前研究的迭代查询和经验合并方法，执行仍使用本项目浏览器与 preflight。

## 入口与闭环

先 doctor、begin --new、experience，再开始独立主题研究：

```powershell
node scripts/luz-crawl.mjs research start "用户的原始主题" --out TASK --mode search
node scripts/luz-crawl.mjs research plan --file TASK/raw/plan.json --out TASK
node scripts/luz-crawl.mjs research run --out TASK --read 2
node scripts/luz-crawl.mjs research review --file TASK/raw/feedback.json --out TASK
node scripts/luz-crawl.mjs research status --out TASK
```

start 固定原主题，召回长期经验；普通搜索用 search，大量／深入调研用 deep。将对象、目标、条件、地区／语言／版本拆成少量必要问题。保留用户限定，不因旧经验擅自改换目标。经验中的每条建议先判断适用性，过期、失败和冲突提示要一并看。

陌生主题先查定义、官方说明与代表性方案。从实际正文学习术语，再选择更准确的组合、限定词、原始来源与反例。关键词是候选假设，查证前不能当事实。词多时拆成不同目的的查询，不把所有同义词堆成一条。

plan 文件：

```json
{
  "questions": [
    {"id":"Q1","question":"主题中的具体待答问题","importance":"required"}
  ],
  "keywords": [
    {"term":"领域术语","aliases":["用户原词","英文别名"],"question_ids":["Q1"],"reason":"该词对哪个问题有帮助"}
  ],
  "tasks": [
    {"id":"q1","platform":"bing","query":"简短且有目的的查询","question_ids":["Q1"],"reason":"本次要验证什么"}
  ],
  "memory_use": []
}
```

后续 plan 只填新的 tasks、keywords 和 memory_use。问题与原主题固定，禁止静默漂移；真正改变范围另开任务。task.id 在整个任务内唯一。URL 阅读任务用 `{id,url,question_ids,reason}`；查询用 `{id,platform,query,question_ids,reason}`。platform 使用 `sites` 已登记、只含小写字母／数字／连字符的入口 ID，大小写或别名先归一；此流程不接受域名充当入口，限定站点应放入 query 的 `site:` 条件。同入口的相同查询及相同原页不重复提交。`memory_use` 记录召回的 key、decision（adopt/adapt/reject）和 reason。

run 自动调用现有 `crawl_preflight.py run/--append`，在同一目录、caller=luz-crawl、stage=research 登记真实搜索和原文。候选多时 `--read 0`，下一轮选择 URL。独立主题循环不能替代 Dev/System/Design 等已有业务阶段的独立记录；那些阶段继续按 preflight.md 提交问题驱动查询，也可用 research memory 召回经验。

## 阅读与反馈

run 返回 sources 的正文归档和完整 candidates；每篇读其 content.json，而不是仅看搜索摘要。`raw/research/review-template.json` 是本轮待填写骨架。feedback 文件：

```json
{
  "round": 1,
  "assessments": [
    {"source_id":"SRC-001","question_ids":["Q1"],"relevance":"relevant","quote":"从该来源正文逐字复制的必要原文片段","locator":"小节或段落","reason":"这段如何回答该问题，适用条件是什么","new_information":true}
  ],
  "learnings": [
    {"term":"正文中的术语","aliases":["确认的别名"],"source_ids":["SRC-001"],"reason":"该术语的含义及适用场景"}
  ],
  "note": "本轮限制、失败路线和下一轮需要改变什么"
}
```

每篇正文均须评价，relevance 取 relevant、partial、irrelevant。partial 表示相关但不足以回答，不计完整覆盖。new_information 按内容判断，不按网址是否新出现。引文必须存在于经哈希验证的正文；学习项绑定相关来源。脚本不能验证翻译或语义正确，智能体要核对条件、否定、范围与新旧冲突。

review 给出已评正文相关率、唯一相关正文数、必要问题覆盖、未覆盖问题和新信息数；这些是本轮人工／智能体评价统计，不是独立准确率基准。同网址不同版本、不同网址相同正文合并计数，各问题保留最后一次评价；可读但无关的网页不计成功。后续再次抓到同一网址时核验本轮真实归档，不用旧正文代替本次读取。

- needs_queries：围绕未覆盖问题、失败原因和新术语继续规划。
- ready_to_conclude：问题与正文数量达到进入结论的条件。继续 preflight review-init、supplement-init、conclude、check，核对发布主体、一手来源、查询方向和完整候选；不能凭这个状态直接宣布完成。
- budget_exhausted：停止继续搜索，报告缺口。不得绕过 evidence-policy 凑结论。
- interrupted：检查已有原文与日志，`research recover` 只恢复已保存结果或标记该轮中断，不自动重放浏览器请求。已落盘的 blocked 批次可正常进入 needs_review，用空 assessments 保存实际失败及原因；未执行／跳过的任务不记失败经验。

同一 feedback 重交幂等；已评价轮次不能被不同反馈悄悄替换。默认最多 6 轮、30 条查询，每轮最多 12 项；start 可指定 --max-rounds 与 --max-queries。执行预算仅控制工具运行，不替代证据下限。

`research recover` 也可恢复 start、plan、review 阶段遗留的死进程锁以及独立经验库锁；核实进程退出后，才清理锁和租约并同步中断的 preflight 状态。活跃进程、未知锁主或损坏库会报错，不能借恢复覆盖。开始时尚未提交 state 的任务返回 needs_start；已等待评价的任务仍保持 needs_review，可以幂等重交反馈。

## 持久化与空间

`review` 自动保存当前主题、问题、查询、入口、相关与不相关来源链接、已验证术语及别名、复核时间。来自后续直接阅读的证据，只有在之前候选池能证明发现关系时才归功于那条查询；预先已知网址的正文只形成术语经验，不冒充搜索效果。

本地独立库位于 `LUZ_CRAWL_STATE/research/memory.json`；未设置时沿用 `data/memory/research/memory.json`，不进 Git。默认 global 范围，项目或私有主题应显式 `--memory-scope <项目或领域>`，精确隔离，不自动跨范围召回。

```powershell
node scripts/luz-crawl.mjs research memory --query "换一种说法或别名" --memory-scope global
node scripts/luz-crawl.mjs research forget --memory-scope global --key RETURNED_KEY
```

同一任务的重复使用不增加独立支持任务数，也不会抹掉该任务先前的负面评价。一次成功为 candidate，至少两个独立任务在有效期内支持为 supported；正负冲突为 mixed，无效查询为 negative，访问受阻或未读为 unverified。默认有效证据超过 90 天需复核，受阻尝试不会刷新旧成功证据的有效期；失败原因与受阻任务数一同召回。只召回短经验，最多 8 条；当前是中文分词、英文词边界、已读别名扩展与评价排序，未引入向量模型。

长期库默认最多 600 条、1,000,000 字节，超限淘汰最旧条目并返回 removed；不保存网页全文、摘录、截图或媒体。互斥原子写保护并发，损坏库报错而不静默重建。策略集中在 data/research-policy.json。

过程文件放 TASK/raw/research，采集阶段不限大小。全部阶段 conclude/check 后，既有封存机制删除 raw，只保留结论 HTML、精简数据和回执，总计不超过 5,000,000 字节。新的经验存在单独的紧凑库，不复制原件规避清理。
