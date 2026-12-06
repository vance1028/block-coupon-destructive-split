# 现场终端协议

启动时公布监听地址对应的端口，全部监听 127.0.0.1。line 使用 UTF-8 JSON 加换行，binary 为两字节大端长度加 UTF-8 JSON，udp 为每个数据报一条 UTF-8 JSON。消息载荷上限为 8192 字节。

TCP 客户端可发 hello。UDP 端先发 listen 登记地址。请求的 id 原样返回。非查询请求的 received 表示来件已存入设备近期记录，物理反馈单独上报。在台架里，操作员提供对应的物理观察。输出的观测包括 device、at、boot、seq、kind、body。read 可带 boot 和 after，返回当代次近期 observations、receipts 和 gap。设备重新启动后 seq 从头开始，旧代次读回得到 gap。短缓存溢出时也可能出现缺口。

控制端使用 line。advance 带 to，推进合成时钟并播出截至该刻的场景来件。inject 带 device、kind、body 写入独立观测。offline、online、restart 和 drop-ack 均指定 device。restart 改变代次，drop-ack 只影响接到的下一条新业务请求的回应。commands 查询台架收到的动作。夹具事件格式为 [at,device,kind,body]，时间单位按现场场景设定。

## 现场来件

eject 给 mold、stroke、cavities、feedTicks。position 给 part、cavity、feedBand。cut 给 part、from、to、stage，物理长度为半开区间的差。press 给 coupon、stage、load 和 head。receipt 给 part、portion、phase。合成配方标记换料时刻的范围不是一条确定接缝。 同腔连续带在换料边界之外可继承该带取样的合格凭据。
