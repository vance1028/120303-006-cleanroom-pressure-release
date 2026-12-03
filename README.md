# 洁净配制区压差证据的分段放行

## 现场资料

这里的设备及业务记录均为合成数据，供本机联调。每个数据流内的来件顺序以文件为准，设备原始读数和不同终端的时序字段各自保留。

`layout` 由 `points` 和 `rules` 描述。每个测点测的是 `plus` 相对 `minus`；`segments` 表示探头参考接口改变时的绑定。读数单位为 `Pa` 或 `kPa`，时刻单位为秒。`clock` 的偏移区间相对配制区公共时标。`movements` 给入室、出室和中途封存标记。记录补交由 `revisions` 标注替代条目，原条目有历史证据价值。`steady` 为设备报告的稳态提示，缺失按未知。
`sampling.maxTrustedGap` 表示稳态连续采样的最大可信间隔，两端都报告稳态才可使用该间隔，参考段切换后重新取证。边界时刻若落在多个可行校时结果中，公开的证明区间须保守覆盖可能暴露。样本各批进入和离开记录由门禁设备 `door` 发出。

`surveyWire` 中 `probe` 是直接观察设备，`fromProbe` 表示转发来源，`errorPa` 为读值误差。 `benchChecks` 是人工校验所能证明的参考接口和适用时段。 `palletWire` 的 `seal` 只对同名托盘生效，`handoff` 记录目的工位曾将多托盘共同接收。`palletEnter` 有测量时标，在有独立门禁校时后才可与探头时标比较。

## 运行

使用 Node.js 24 与 npm，无需安装第三方服务或 npm 包。用以下命令查看设备来件并检查资料和联调发送端。

    npm test
    node tools/device-feed.mjs show inputs.json readings

发送端接收 JSON 文件中的对象数组。每次请求向提供的本机地址发送一个 `{stream, record}` JSON。使用 `send` 动作，并在流名后传入本机接收地址，即可将来件依文件顺序逐条送达。接收端的非 2xx 响应会停止发送。

## 本地终端通讯

设备替身监听本机回环地址。可在不同终端分别运行，端口 0 时输出系统分配的端口。

    node tools/fixture-peer.mjs inputs.json

通讯使用 TCP，一行一个 UTF-8 JSON 对象。来件流可按记录偏移读取，相同偏移重复读取得到相同记录。发给替身的请求包含 `op`、`stream`、`offset`、`limit`。读取用 `op=poll`，`offset` 从 0 开始，`limit` 是本次最大记录数。设备逐行返回 `kind=input`、`stream`、`offset` 与原 `record`。一页最后以 `kind=end` 返回 `next` 与 `complete`。偏移只是传输位置，各现场设备的消息身份以资料字段为准。

发出控制或办理送达命令时使用 `op=command`，附请求 `id` 与业务 `data`。终端把收到的原命令写到标准输出，并回复同一 `id` 的 `kind=transport-ack`。该收讫回执仅表示终端收到字节。业务状态、动作结果或实物证明仍以对应现场来件为准。

可把不同时间到达的记录放在一个文件的不同数据流中，也可为各设备进程提供不同资料文件。替身只交换所给来件，不推导设备动作或业务结果。基线测试会启动本机 TCP 及 HTTP。

## 设备接入与质量交接服务

`src/` 是本服务，纯 Node.js 内置模块实现，分三层：

- `src/lib/units.mjs`、`clock.mjs`：单位归一（Pa/kPa 不混同）与独立网关校时的偏移展开。
- `src/lib/topology.mjs`、`movements.mjs`、`pallets.mjs`：测量拓扑、稳态证据链、门禁暴露窗、分托盘判定。
- `src/lib/credentials.mjs`、`engine.mjs`、`store.mjs`：只追加接入存储、放行凭据全生命周期与重算引擎。
- `src/lib/peer-client.mjs`：按上面的 TCP 协议接入替身（分页 poll、断线按偏移续读、command 收讫）。
- `src/lib/app.mjs`、`src/server.mjs`：HTTP 接入与办理端。

### 启动与联调

    node src/server.mjs --port 8080 --layout inputs.json     # 物理关系来自资料的 layout
    node src/server.mjs --config config.example.json         # 或用配置登记各设备 peer 地址
    node tools/demo.mjs                                      # 端到端演示（自动起服务与三个替身）

接入有两种方式，可混用：设备替身经 `POST /peers/connect` + `/peers/drain` 走 TCP 分页拉取；
联调发送端经 `POST /ingest` 收 `{stream, record}`（与 `device-feed send` 同协议）。
两种来件都进入同一个只追加存储，消息身份以资料字段为准，传输偏移不作身份；迟到数据照常入库参与重算。

### 办理流程（值班员 → 质量员）

1. 值班员 `POST /shift/open` 开班；未开班时任何来件返回 `shift-closed`。
2. 分别接驳探头、门禁、批次终端（可指向不同进程/端口），拉取各自数据流；`/peers/command`
   只返回 `transport-ack`，业务结果仍以现场来件为准。
3. `GET /state` 查看稳态证据链、交叉冲突、被人工校验排除的观察、各批次与托盘结论。
   结论分 `releasable`（可放行）、`waiting`（等待 `door`/`dwell`/`probe` 证据）、
   `held-noncompliant`（实测不合格，补交不能推翻）。
4. 质量员 `POST /reviews` 对 `permitRequests` 办理复核：`approved`/`waiting`/`rejected-noncompliant`。
5. `POST /credentials/issue` 仅对可放行对象签发，凭据固化当时的环境与暴露关系；
   `GET /credentials/{id}` 随时复核固化依据与当前影响状态。
6. `POST /handoffs` 按合批接收给出本次可转交（封存且路线完全有证）与须隔离的托盘，
   并保留当时合批依据。
7. 巡检补交参考切换或门禁边界后，引擎重算影响：受影响凭据转 `affected` 并暂停其转交，
   不牵连独立区间/其他批次。影响消除后不自动恢复，质量员显式
   `POST /credentials/{id}/confirm` 确认，或 `/reissue` 重新签发（新旧凭据互相留痕）。
8. 已发生的下游接收在现场重测、核对封签后 `/ratify` 追认；追认范围不得超出凭据托盘，
   合批中未受影响的托盘可隔离后继续办理。

### 证据口径（与业务规则对应）

- **参考段切换**：`segments` 改变探头绑定后重新取证；稳态链只在同一段内、相邻读数都报
  `steady` 且间隔不超过 `maxTrustedGap` 时连续。`steady` 缺失按未知，不入链。
- **校时不确定**：跨设备比较先把本地时刻按 `clock.offset` 展开成公共时标区间，
  证明区间保守覆盖可能暴露；设备未独立校时时其测量时标不可与探头比较。
- **两路巡检交叉**：不同独立路线在共同时间窗的值域（含 `errorPa`）不相交即判冲突，
  冲突窗口不得挑选有利路线；`benchChecks` 人工校验只排除其参考接口与适用时段证明得了的区段。
  `fromProbe` 转发件归并到来源探头，不算第二份独立支持。
- **封存与分托盘**：未封存托盘经过的区间需要环境证明；封存后按实际 `seal` 确认去向，
  同一批次的托盘可因封存状态与各自路线得到不同办理结果。

