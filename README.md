# 县域冷链交接站

县仓装车员、司机与门店收货员用本地站核对周转箱从装车到收货的实际经过。记录器可以迟交或重复上传二进制页。先行留置的箱在证据补齐后可以继续办理，先前的收货凭证保留当时的结论及出处。合成夹具只用于本地演练。

## 启动与检查

环境固定为 Node.js 22.23.4 和 npm 10.9.9，持久化使用内置 SQLite。服务仅绑定本机回环地址，使用受信的本机客户端。无需第三方依赖或外部服务。

```sh
npm test
npm run build
npm run acceptance
node src/station/cli.js configure station.sqlite fixtures/depot.json
npm start -- station.sqlite 8181
```

装车站与门店的日常操作也可通过 `node src/station/cli.js apply STATE.sqlite ACTION REQUEST.json`、`page STATE.sqlite PAGE.bin`、`query STATE.sqlite KIND FILTER.json` 在本机完成。原件导出后可以用 `node src/station/cli.js verify PROOF.json` 离线核验。账户、人员和食品安全准线应由现场系统确定，此服务保存调用方提交的业务身份。

## 业务契约

- 部署定义仓库、门店和产品温控参数。行程定义车辆、停靠顺序及每舱温区、载重和箱位。装箱必须符合两种容量和温区，同舱后卸的箱先扫入。装加载重与实物扫码同一笔提交，试排查询给出可用舱位与不能装入的原因。运行中的车不可用于另一行程。
- 物理标签和记录器在已有未完结箱趟时不可再次绑定。一次记录器启动标记永久归属原箱趟，按原始页身份识别重试或冲突。装车前可以移除待装箱。车辆按计划到店，到店未处理箱可以办理实际拒收并随车返回。全部停靠办理完后，只有回仓确实扫到应退的每只箱，才释放其设备与标签登记。
- 普通交接按实际到店时刻结算从装车开始的运输区间。每条正常采样从该时刻起解释到下次采样、覆盖上限或检查区间终点中的最早处。计量单位为百分之一摄氏度，合法范围包括边界。失效标记、缺采样、采样陈旧属于缺证明，累计超出允许区间的时间跨过阈值属于已知超温。已知超温与缺证明同时存在时可见超温原因及各缺口。允许一次同时接收合格箱和留置箱。手续遗漏或混入其它站点的标签会使整笔交接失败。
- 门店可凭原箱标签核查留置。补传改变当下资格后需要实际重新办理。退回随车必须在本车仍停于该门店时实际扫描；可在司机离开后复核留置。收货凭证按原判定独立核验，晚来记录保留但不改变这些历史证明。
- 手持设备可按自己递增的序号提交一批扫描。扫描包含与单笔办理相同的请求号，服务按入账顺序完成。重送同一批次返回原来结果，同一批任一项失败时完整撤销。手持机上传的顺序表达办理顺序，操作时刻取接收站的当前时间。仓库和门店可根据下一个缺失批次恢复上传。

## 本地接口

提交业务动作使用 `POST /v1/operation/<action>`，正文为含 `operation` 和 `input` 的 JSON 对象，`operation` 为客户端稳定标识。新动作返回 201，相同请求的重试返回 200。失败响应包含可处理的 `code` 与 `message`。装车预览只读，实体状态仍以已提交的扫码为准。

| 动作 | 参数 |
| --- | --- |
| `create-route` | `route, vehicle, stops, compartments`，舱配置见演练脚本 |
| `attach` | `route, trip, tag, logger, boot, store, product, lot, grams, slots` |
| `load`、`unload`、`release` | `trip, tag`，装车另有 `compartment`，移除待装箱另有 `reason` |
| `depart`、`arrive`、`leave` | `route`，出发另有 `vehicle`，到店或离店另有 `stop` |
| `handover` | `receipt, route, store, staff, tags` |
| `refuse`、`decide-hold` | `trip, tag, store, staff`，拒收另有 `reason`，留置动作选 `review` 或 `return`，退回另有理由 |
| `close-route` | `route, depot, tags` |
| `scanner-batch` | 输入含 `scanner, batch, scans`，每个扫描含 `action, operation, input` |

`GET /v1/query/<kind>` 通过查询参数提供条件。常用查询有 `trip?trip`、`route?route`、`assessment?trip`、`receipt?receipt`、`pages?trip`、`page?trip&sequence`、`journal?route`、`proof?receipt&trip`、`lot?lot`、`lot-custody?lot`、`equipment-history?tag`、`desk?route`、`scanner?scanner`、`scanner-batch?scanner&batch`。带参数对象的装车试排从本地 `query` 命令或程序接口使用 `placement`，输入含 `route, trips` 及可选的有序 `placed`。支持翻页的查询返回 `next` 用作 `after` 游标。

## 记录器格式与证据

`POST /v1/page` 接受不压缩的 `application/octet-stream`。协议使用小端整数。14 字节页头含标记 `0x4344`、版本 1、保留零、四字节序列号（设备）、两字节启动标记、两字节页序、采样条数、保留零。页码从零开始，同一启动最多两天。每条记录有四字节自绑定起的毫秒、两字节有符号温度、一字节测量状态，0 为正常，1–3 表示设备判为无效。刻度严格递增。末尾为覆盖其前全部字节的 CRC-16/CCITT-FALSE。重叠页中同刻度同值可重送，冲突整页回滚。取证包保存相应的接收页、时钟起点、产品规则与收货凭证，摘要校验传输完整性。

测试覆盖舱位、装卸次序、原子扫码、错站、重复操作、真实温度跨度、迟交补证和数据库重启。端到端演练会使用真实本机接口和自行编码的二进制页，让收货留置在服务重启后获得新证据，并核对原始凭证。

