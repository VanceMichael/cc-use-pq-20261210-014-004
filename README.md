# 分层贴纸套件工作台

供馆校工作台验收一套虚构的分层贴纸。分装材料可以来自不同的批次，只有实际收到的原件和工作台版号匹配，再核对部件位置、上下层支撑与试贴时的动作，才可出具交接凭据。

使用 `npm run build` 编译，`npm test` 运行测试，`npm run acceptance` 复核一次从收件、拼装到凭据查阅的流程。编译后使用 `node dist/src/main.js help` 查看所有命令。功能使用合成图层和本地文件。

## 来件和工作台

`pack` 从描述文件生成层文件，`inspect` 可查版号、层次和部件。每层的描述包含 edition、layer 和 pieces。部件包含 id、x、y、width、height 和 under，第一层没有下方支撑件时 under 为 0。工作台说明含 edition、width、height 及分层 required，标明必须拼装的部件号。

到件清单的每项有 serial、claimedLayer、claimedEdition、file。`inventory` 区分正确到件、内容冲突、旧版和缺件。`pack-lot` 将原件按目录装箱，`lot` 对照目录和实际字节。目录完整但来件未收全时，已完成原件和截断原件的范围分别列出。

## 试贴和复检

`trial` 根据工作台、原件和试贴动作回查是否能拼装。试贴依次登记 index、participant、kind、layer、piece 和 fingerprint。kind 为 place、review 或 remove。试贴采用的原件应与本轮选择一致。部件撤下后重新安装，需要新的复检。`rework` 可查导致其他层暂时无法继续的上游缺件。

`issue` 仅签发已完成的试贴凭据。`verify` 独立打开并复算。用 `area` 查验这些部件的原始覆盖，用 `surface` 查看试贴成品的实际最上层，用 `pick` 查位置下的部件。用 `compare` 或 `review-change` 对比新旧版。每版的实际来件与试贴都独立保留。

独立复检时，记录核查的人、对应的试贴动作及层原件。用 `reinspect` 整理每件的独立复检结果。`send-show` 只放行已独立复检的展示材料，`receive-show` 可以按接收点打开交接件并核对结果。摘要校验用于发现来件变化。

## 紧凑整箱与新旧编码对照（pq-20261210-014-004）

旧 `SKT1` 层文件每件固定 14 字节定长记录，网格类贴纸的坐标/格线大量重复。新增 `SKT2` 紧凑层（`pack-compact`，或 `pack SHEET JSON DEST skt2`）：六个数值字段按部件顺序做 zigzag 差值 + LEB128 变长编码，默认再经 deflate 去除网格重复；`inspect` 与所有既有入口（`inventory`、`trial`、`issue`、`pack-lot` 等）通过 `openSheet` 自动识别 SKT1/SKT2，无需区分编码。

新增 `SKL2` 紧凑整箱（`pack-compact-lot ARRIVALS OUTPUT`，或 `pack-lot ARRIVALS OUTPUT skl2`）：目录使用变长说明，每件携带与编码无关的 `physical` 实物身份（规范化层语义后取 SHA-256，SKT1/SKT2 同一原件相同），并可用 `refFingerprint` 在来件清单中声明它对照的旧编码原件摘要。`lot` 与 `receive-lot` 自动识别 SKL1/SKL2，逐条给出 `complete`、`bad-payload`、`incomplete`、收到字节数与偏移；目录摘要先验，坏件范围已知时 `receive-lot LOT BOARD` 只把完整好件交给 `inventory` 继续核验。

同一套网格实物的完整新交接件字节数不超过相同来件旧交接件的三分之二（`examples/pq-acceptance.ts` 用 288 件网格实测约 0.13；纯差值编码也约 0.45）。

跨批次追查用台账清单（`trace LEDGER_MANIFEST [SERIAL]`、`reconcile LEDGER_MANIFEST`）。清单 `packages` 每项为 `{label,kind,path}`，`kind` 取 `lot`（自动识别新旧箱）、`receipt`（KRC1 凭据）、`sheet`（单件层文件，需 `serial`）或 `envelopes`（到件清单路径）。台账按 `physical` 归并：两种编码的同一原件、以及跨箱重传，只形成一条 `physicalDeliveries` 确认（保留 `encodings`、`occurrences` 与来源包）；同一收件号下出现不同 `physical` 时报告 `conflict` 双变体，逐件列出每个来源包、编码、字节/偏移、状态、显式对照，以及哪一张凭据、哪一轮试贴（`trialRounds`）完成过该实物的复检动作。清单还可带 `currentReceipt` 与 `legacy:[{label,notes,receipt?}]`，`trace SERIAL` 会附加 `reuse` 裁决；独立命令为 `legacy-check CONFIG`（配置 `{currentReceipt,legacy:[{notes,receipt?}]}`）。裁决按板面签名（版号/范围/required）、当前选中实物身份、当轮复检动作谱系与独立人员逐项核对：被替换层的旧复检给出“来件已替换”等原因且 `reusable:false`；仅更换编码但实物与板面未变的旧记录可继续作为依据，但不替代本轮重新复检。

接班人只收到自己负责区域时，用 `send-zone ZONE_CONFIG OUTPUT` 生成 `KZH1` 区域交接件（配置含 `zone`、`receipt` 或 `board/arrivals/actions/participant`、`scopeLayers/scopeSerials`、`notes`、`ledger` 或 `ledgerManifest`、`conflictSerials`、可选 `legacy`）。包内只嵌入本区域实际采用的层原件、区域试贴动作、独立复检单、冲突范围与旧记录裁决；`receive-zone FILE [ZONE]` 独立校验外层与每件摘要、动作指纹指向的实物及部件存在性、按正式复检规则复算区域好件、重算旧记录裁决并核对冲突范围，返回 `verified`。区域标记不符或摘要被改都会拒绝打开。`npm run pq-acceptance` 一键复核“旧件先寄→首批损坏/不全→新格式分件补到→一层替换→追查与区域交接”的完整场景。

所有新命令均提供别名（`pack-v2`、`pack-lot-compact`、`compact-lot`、`serial-trace`、`delivery-ledger`、`send-area`/`receive-area` 等），`node dist/src/main.js help` 列出完整用法。
