# 室内雪馆气闸开启的湿负荷与入场调度

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

本目录原本只有输入读取与线格式测试；联调服务、账本规则和开口折算是在此之上新增的，
不改动 fixtures 原始字节与 manifest 校验。

## 交换约定

capped 表示入口计划，door-close 为物理关门，flush 为置换实测。cycle 标识闸室一轮。load 是无单位湿负荷区间。wait 为最长候场时长。

## 读取资料

fixtures/wire.json 含两次 TCP 连接的分片，十六进制内容拼接后为 UTF-8 的换行分隔 JSON。测试只用回环地址重新传送字节。channel 标明记录种类，session 是来源局部键，record 为原记录。分片边界没有消息含义。

使用 Node.js 24.22.2 和标准库。运行 node --test 核对输入及回环通信，运行 node input.mjs 查看输入摘要。读取入口也接受同结构资料目录。manifest.json 保存规程和记录原件的 SHA-256。

## 本地联调服务

```sh
node server.mjs --import fixtures        # 启动并导入合成资料
node server.mjs --import fixtures --port 8787
```

服务只监听回环地址，账本在内存里；`--import` 会用 fixtures 建立初始现场。浏览器打开启动时打印的地址即可。没有前端构建步骤，页面、脚本和样式都由这个进程直接提供。

### 页面能做什么

- **现场**：每个闸室按实际开门周期显示两扇门各自的状态（开过 / 过门但未确认关严 / 当前关严）、本周期是否完成置换、闸室内还剩哪些队伍和人数范围、还可以再接多少人。主馆余量把训练面预留先扣掉。
- **安排下一批**：输入队伍、到达时刻和湿负荷区间（也可按外门开口时长 × 室外湿度折算），得到每个闸室的候选动作、拒绝原因和可拆批方案。
- **落一份后续场次**：门关严、闸室空、实载够、主馆余量够才会写入；计划会占用实载和湿负荷，直到取消。
- **补一条现场信号**：模拟门机补到旧的关门信号或有人手动开了另一扇门；旧周期信号只记在原周期。
- **导入**：粘贴同结构 JSON，或重读服务启动时声明的资料目录。只接受该目录，避免把任意路径当导入入口。

### HTTP 入口

| 方法与路径 | 用途 |
| --- | --- |
| `GET /status` | 现场汇总，可加 `?now=` 计算候场已过时长 |
| `GET /vestibules`、`GET /vestibules/:id` | 各闸室门态、置换、实载与等待 |
| `GET /budget` | 主馆除湿余量（未导入主馆资料时 409） |
| `GET /events`、`GET /plans`、`GET /groups` | 原始记录与计划 |
| `GET /load-estimate?minutes=&humidity=` | 开口时长折算负荷区间；`plannedMinutes/actualMinutes` 补算超时开口，`previousHumidity/nextHumidity/loadLow/loadHigh` 按新湿度重估 |
| `POST /messages` | 单条或多条线格式报文对象 `{channel, session, record}` |
| `POST /propose` | `{group, load?, openDuration?, outdoorHumidity?, arrivedAt?, now?}` |
| `POST /plans` | `{group, vestibule, load, cycle?, now?}` |
| `DELETE /plans/:id` | 取消计划，释放占用 |
| `POST /import` | `{folder}` 或 `{snapshot}`，整体替换账本 |
| `POST /reset` | 清空内存账本 |

### 判定规则

- **三种门信号不互替**：开过（door-open 或有人进入/过门）、当前开（开过且没有更晚的关门）、关严（关门信号不早于最后一次开或过门）分别判定。置换完成还要晚于本周期最后一次进入。外门未关严时不开内门；本周期未置换时也不开内门。
- **两门不能同时开**：任一扇门未确认关严就清空可开位置；明确记录到一扇门仍开着时又开另一扇，会作为互锁冲突提示。
- **按实际开门周期归类**：事件按 `device + cycle` 分组，补到的旧周期信号保留原周期号，并标为 late，不参与当前门态。
- **共享主馆余量**：`可用 = 除湿能力 - 训练面预留`，已用 = 本周期的闸室负荷（置换按上下界扣减）+ 未取消的计划。判定用最坏情况 `remaining`，同时给出乐观值 `remainingHigh` 供班组参考。
- **实载与候场**：`free = 容量 - 闸室内等待人数上界 - 已排计划人数`；等待人数按 `队伍人数 - 已观测过门人数上界` 到 `队伍人数 - 已观测过门人数下界` 记。超过 `wait` 的队伍会被标为超时。

## 测试

```sh
node --test
```

- `input.test.mjs` 核对原始字节与清单。
- `wire.test.mjs` 用回环连接重放分片，覆盖跨分片 JSON、UTF-8 切分、坏报文报错。
- `ledger.test.mjs` 覆盖门态、晚到信号、置换、互锁、共享余量、拆批与导入校验。
- `load.test.mjs` 覆盖开口折算、超时补算与湿度变化重估。
- `server.test.mjs` 覆盖页面、JSON 入口、导入范围、计划冲突与重置。
