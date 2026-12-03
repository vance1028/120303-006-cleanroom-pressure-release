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
