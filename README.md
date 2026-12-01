# 分布式光伏逆变器的限发斜率与储能接纳

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

## 交换约定

target 仅发令，limit-active 为实际定值。slope 表示每单位可证下降量。accepted 仅批准充电，absorbed 是实际吸收。power 区间闭合。

## 读取资料

fixtures/wire.json 含两次 TCP 连接的分片，十六进制内容拼接后为 UTF-8 的换行分隔 JSON。测试只用回环地址重新传送字节。channel 标明记录种类，session 是来源局部键，record 为原记录。分片边界没有消息含义。

使用 Node.js 24.22.2 和标准库。运行 node --test 核对输入及回环通信，运行 node input.mjs 查看输入摘要。读取入口也接受同结构资料目录。manifest.json 保存规程和记录原件的 SHA-256。

---

## 本地设备联调与调度分析（本次交付）

在上述读取/回环契约之上，`src/` 提供一套零依赖（仅 Node 标准库）的本地联调与归因工具：

| 模块 | 职责 |
| --- | --- |
| `src/interval.mjs` | 闭合区间运算（加减、交集、`min(可用, 定值)` 包络、功率→电量） |
| `src/protocol.mjs` | 增量 NDJSON 解析器（跨分片残片）、hex 会话解码、回环 TCP 回放/客户端 |
| `src/ramp.mjs` | 斜率轨迹、爬坡腿接续、设备状态重建（confirmed / ramping / arrived-unconfirmed）、电池许可-拒收-实际吸收分离 |
| `src/ledger.mjs` | records.json 事件按设备/种类路由成上下文；wire 流与 records.events 同源核对 |
| `src/reconcile.mjs` | 馈线窗口保守外送包络（已证区间＋生效定值＋保证斜率＋已证电池接纳）、能量平衡、**三类电量分开** |
| `src/planner.mjs` | 多站点/多容量安排的下一日窗口规划：可行性判据、削减分配（proportional / fastest-first / capacity-first）、爬坡提前量建议、馈线可承诺余量 |
| `src/plant-sim.mjs` | 合成逆变器/储能/站表仿真器与回环 TCP 设备网关（斜率回读、limit-active、温度拒收、负载波动） |
| `src/commissioning.mjs` | 联调编排：阶段 A 回放 wire 两会话并对账；阶段 B 实时闭环（t=5 发令→t=7 拒收→t=8 保守切换→回读验证） |
| `src/report.mjs` / `src/cli.mjs` / `src/link-demo.mjs` | 中文值班报告、命令行、可运行演示 |

### 运行

```bash
node --test                 # 全部 33 个测试（含原有 5 个契约测试）
node input.mjs              # 原有输入摘要（manifest 校验）

node src/cli.mjs ledger     # 台账 + wire 同源核对 + t=9 设备状态快照
node src/cli.mjs reconcile  # [--span 7,8] [--at 9] [--json] 三类电量归因
node src/cli.mjs plan       # 下一日多站点窗口（默认 fixtures/next-day-plan.json，可传自己的计划文件）
node src/cli.mjs link       # 本地 TCP 设备联调全流程（--fast 加快节拍，--json 输出结构化结果）
node src/link-demo.mjs --fast
```

`fixtures/next-day-plan.json` 是值班员可编辑的下一日安排样例：两个站点、五种窗口、三种容量分配，其中一个窗口故意只给 1 个时隙提前量，用于检验爬坡能否兑现并给出“建议提前 1.75 个时隙发令”。

### 合成场景的关键结论（与 fixtures 数字一一对应）

- t=5 下发 I1 target=5（旧定值 9，slope=2，保证 t=7 到达）、I2 target=4（旧定值取已证上界 7，slope=1，t=8 到达，**无 limit-active 回读**）；B accepted=4。
- t=7 I1 `limit-active=5` 确认；B `rejected=4` 注销旧许可（拒收值与许可值相同），温度后 [7,8] 片内无吸收，[8,9] 实际 `absorbed=[1,1]`，故下一窗只认 `guaranteed=1`。
- [7,8] 站表 `feed=[6,8]` 跨 `feedMax=7`。用“零电池吸收＋保证斜率轨迹”重建的保守峰值外送恰为 **8 kW @t=7**（I1=5、I2 爬坡中定值 5、负载下界 2），复现站表上界；前瞻口径只计电池保证 1 时峰值为 7，恰好守限但零裕度。
- 电量三分（[7,8]，1 个时隙按 1 小时计）：
  - **预计弃光**（发令计划＋斜率轨迹＋reference 未受限区间）：`[2,6] kWh`（I1 [2,3]、I2 [0,3]）；
  - **确有证据为调节丢失**：`[2,3] kWh`，仅 I1——target＋limit-active＋`irradianceFit=true` 的反事实区间三条证据链齐备；
  - **未知/不可归因**：`[0,3] kWh` 归 I2（无生效回读、`irradianceFit=false`、实测带与未受限下沿重叠），另列负载自然下降 `[0,2]`、电池许可缺口 `[0,3]` 与“总表只能限合量、不能分配到组板”三类混杂。
- t=8 对 cap=6 的下一窗，维持现令保守峰值 6（零裕度）；按裕度 1 的 fastest-first 方案下发 **I1 5→4**，仿真器在 t=8.5 回读 `limit-active=4`，[9,11] 站表峰值由切换前 7.91 降到 4.33 kW，降功率有效。
- 规划器对 E1 的 cap=6/提前 3 窗口独立还原出经典安排 **I1=5、I2=4**；西厂三台机的紧窗口给出 **J1=9、J2=8、J3=6**。

### 证据纪律

1. `target` 只是发令；只有 `limit-active`（或变更期间的 `slope` 回读＋到达确认）能证明实际定值。缺回读的设备状态标为 `arrived-unconfirmed`，不得声称其相同限额已执行。
2. 站端总表只约束合量；任何组板级归因都必须有该设备自己的回读/实测，否则进入 `unknown`。
3. 电池 `accepted` 是许可、`absorbed` 是实际；被 `rejected` 注销的许可不得进入下一窗可行性约束，只使用 `storage.guaranteed` 与拒收后的吸收回读。
4. 所有结果以闭合区间包络给出，不把区间伪装成点值；预计（计划口径）、已证（证据口径）、未知（残差口径）分列，不相加冒充总量。

### 测试

`src/*.test.mjs` 与根目录原有测试一起由 `node --test` 运行，覆盖区间运算、协议分片/回环、状态重建、三分归因、规划分配、CLI 子进程与端到端联调闭环。
