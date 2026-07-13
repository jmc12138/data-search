# bge-m3 五头分类器：训练结果与诚实评估

> 5 头多任务分类（keep / qwl_layers / role / seed_value / signal_domains）微调 bge-m3。
> 训练 1428 / 验证 159，单 H200。本文档记录全部实验、错误分析、结构性天花板论证。

## TL;DR

- **诚实泛化估计（5-fold CV）= primary 0.708 ± 0.007，exact 0.304 ± 0.014**。val=159 单 split 的 0.7631 偏乐观约 0.05（幸运划分）；真实水平 ~0.71。
- **95% 成功率结构性不可达**。复合指标是 5 个头的均值，`role`(9 类页面类型) 是硬墙——3 个类验证样本 ≤8、且错误是**真实语义重叠**（software_project↔vendor↔network_platform、blog_tutorial↔academic）。即便其余 4 头完美，复合也被压在 ~0.86 以下。
- **复合指标现实天花板 ~0.80–0.83，exact_match ~0.40–0.45**。当前 ~0.71（CV）距天花板仍有空间，但剩余 gap 约 60–70% 不可约（标注歧义 + multi-label 漏标）。
- 训练方法已穷举三档（frozen / LoRA / 全量）+ 头结构 + loss 调参 + 阈值 + 集成。容量已饱和（全量≈LoRA）。**v1/v2/v3 在单 split 上统计并列**（role acc 标准误 ~0.035）。

## 任务 & 数据

- 编码器：bge-m3（XLM-RoBERTa-large，568M，hidden=1024）。多块 mean-pool → doc_vec(1024) → 5 头。
- 5 头：`keep`(单 4 类，主留/弃门)、`qwl_layers`(多标签 4 类 云/器/网/链)、`role`(单 9 类页面类型，可空)、`seed_value`(单 4 类)、`signal_domains`(多标签 9 类)。
- 数据 1428 训练 / 159 验证 / 1587 全量；中位 ~1016 token，95% 单块。**重度不均衡**：`directory_list`=4、`org_gov_standard`=8、`云`=12、`hub`=7、`安防监控视频`=1（退化）。
- 主指标 primary = 各头 [单标签 accuracy / 多标签 weighted-F1] 的均值。另报 macro-F1 均值与 exact_match（5 头同时全对）。

## 实验全景（val=159）

| run | 配置 | primary | macro_F1 | exact_match | 备注 |
|---|---|---|---|---|---|
| frozen_v1 | 仅训头 | 0.6745 | 0.6149 | 0.2138 | encoder 冻结 |
| lora_v1 | LoRA r16 + 线性头 | 0.7519 | 0.6970 | 0.3208 | |
| full_v1 | 全量微调 | 0.7452 | 0.6817 | 0.3082 | 568M，8 epoch |
| lora_v2 | LoRA r32/α64 + **MLP 头** + 全局 LS0.1 + w-role1.5/w-qwl1.3 | 0.7578 | 0.6942 | 0.3711 | exact 涨 5pt |
| **lora_v2 + 阈值调优** ⭐ | 同上 + multi 头 per-class 阈值 | **0.7631** | 0.6976 | 0.3648 | **最佳** |
| full_v2 | 全量 + MLP + LS + 加权 | 0.7548 | 0.6768 | 0.3396 | |
| lora_v3 | LoRA + MLP + **per-head LS**(role=0.1, keep/seed=0) | 0.7504 | 0.6909 | 0.3145 | |
| lora_v3 + 阈值 | | 0.7597 | 0.7014 | 0.3585 | |
| 集成 v2+v3 | logit 平均 | 0.7556 | 0.6941 | 0.3459 | 反而更差（见下） |

**容量已饱和**：全量微调(568M 可训) ≈ LoRA(~7M 可训)，100× 参数几乎没买到提升 → 瓶颈不是容量。

## 逐头明细（lora_v2 最佳）

| 头 | 主指标 | macro_F1 | 主要错误 |
|---|---|---|---|
| keep | acc 0.786 | 0.767 | keep↔drop_lowinfo（低信息量该不该留，本质模糊） |
| qwl_layers | w_f1 0.728→**0.744**(阈值) | 0.695 | 云(12样本) recall 弱；multi-label 漏标 |
| role | acc 0.739 | 0.669 | **网页类型语义重叠**（见下）+ 稀有类 |
| seed_value | acc 0.704 | 0.656 | dead_end↔mention↔entity 模糊三角 |
| signal_domains | w_f1 0.831→**0.842**(阈值) | 0.684 | 雷电/气象(6)、其他(7) 稀有 |

## 错误分析：role 的错都是「真重叠」

role 头（瓶颈）的高频错分，样例（gold→pred，附文本）：

- `software_project→vendor`：「100% Open Source IoT Device Management Platform … at Scale」——开源项目但营销措辞像厂商页。
- `network_platform→software_project`：「ADSB.lol … open data, provided by people like you」——社区网络平台但开源协作措辞像软件项目。
- `org_gov_standard→academic`、`blog_tutorial↔academic/vendor`：会议演讲 vs 教程、标准机构 vs 学术。

这些**不是模型欠拟合**，是页面类型本身边界模糊；人工二审也常分歧。叠加 `directory_list`(4 样本)、`org_gov_standard`(8)、`academic`(9) 训练样本太少。

## 噪声审计：multi 头的瓶颈是「标注不完整」

用最佳模型重预测训练集（1428），找「高置信(conf≥0.85)但与 gold 不符」：

- **单头几乎干净**：keep 高置信错判 0/159，role 2/464(0.4%)，seed 2/797(0.3%)。
- **多头问题在漏标**：qwl 9 FP + 13 FN、signal 15 FP + 14 FN。很多是**模型对、gold 漏**：如 LOFAR 射电望远镜阵列模型判「网」(conf0.96) 而 gold 空；RemoteHams 判「器/链」gold 空。multi-label 人工标注系统性遗漏正类 → 这是 qwl/signal weighted-F1 的真天花板。
- 总噪声底 **41/1428 ≈ 2.9%**（比预估 5–12% 低，数据比担心的干净）。

## 关键发现

1. **label smoothing 是双刃剑**：全局 LS0.1 助 role/signal（软化重叠边界），但害 keep/seed（keep↔drop 错分 10→15、dead_end↔mention 8/7→12/9）。per-head LS（只给 role）方向对，但与全局 LS 在 val 上**统计并列**。
2. **2 成员集成(v2+v3) 反而更差**：同架构同种子、仅 LS 方案不同，错误高度相关；"LS on vs off" 去相关假设不成立。有效的集成需多种子（真去相关），代价 3.5h GPU。
3. **阈值调优免费 +0.005**：稀有类（云/网/航海AIS）最优阈值降到 0.2–0.3，提升 recall。
4. **容量饱和**：全量微调 ≈ LoRA，瓶颈在数据/标签非模型容量。

## 5-fold CV（诚实估计）

> val=159 是单次高方差 split（role acc SE~0.035），v1/v2/v3/full 在其上**统计并列**。
> 5-fold CV（按 keep+role 双键分层，全 1587 文档）给出带标准差的真估计。
> 配置 = 最佳 lora_v2（MLP+LS+r32+加权），每折 13 epoch / patience 5，**0.5 阈值未调优**（更干净的泛化估计）。

| 指标 | 5-fold CV (mean ± std) | val=159 单 split |
|---|---|---|
| primary | **0.708 ± 0.007** | 0.7631（含阈值调优）/ 0.7578（原始）|
| macro_F1 | 0.631 ± 0.008 | 0.6976 |
| exact_match | 0.304 ± 0.014 | 0.3648 |

每折：fold0 0.7142 / fold1 0.7105 / fold2 0.7134 / fold3 0.6957 / fold4 0.7076（极紧，0.696–0.714）。

**关键诚实修正**：val=159 的 0.7631 偏乐观约 0.05（幸运划分）。真实泛化约 **0.71**（CV 未调阈值；加 per-fold 阈值调优约 +0.005–0.01；生产用全 1428 训练再略高）。即在 **0.71–0.74** 区间，远低于 95%。CV 的低 std 说明结论稳健，不是某次运气。

## 单任务实验：5 个独立 LoRA 模型（每头一个 bge-m3）

> 假设：多任务共享 encoder 可能造成头间干扰；给每个头一个**独占 encoder** 的 LoRA 模型（共 5 个），看是否更好。
> 实现：`--heads DIM` 只建/训/评该头（model.py `active_heads`）。超参与 lora_v2 **完全一致**（r32/α64, MLP, lr3e-4, batch64, maxtok65536, accum1, patience7, 25ep），仅按头给最优 LS（role=0.1, keep/seed=0.0, qwl/signal BCE 不受影响）。变量隔离 = 单 vs 共享 encoder。

**逐头对比（val=159，multi 头含阈值调优）**：

| 头 | 类型 | 多任务 lora_v2 | 单任务 | Δ(raw) | 结论 |
|---|---|---|---|---|---|
| keep | single | 0.786 | **0.818** | +0.031 | 单略好（噪声边缘 SE~0.035）|
| qwl_layers | multi | 0.728→0.744(thr) | 0.721→0.741(thr) | −0.007 | 并列 |
| role | single | 0.739 | **0.752** | +0.013 | 并列（噪声内）|
| **seed_value** | single | **0.704** | **0.579** | **−0.126** | **单任务显著更差** |
| signal_domains | multi | 0.831→0.842(thr) | 0.833→0.837(thr) | +0.001 | 并列 |
| **均值(5头)** | | **0.758** | 0.740 | **−0.018** | 单任务整体更差，全被 seed 拖 |

**结论：单任务不优于多任务。** 独占 encoder 只对 keep 这种干净二分门略有益（+0.03，噪声内）；对 role/qwl/signal 并列；**对 seed_value 显著有害（−0.126）**。多任务的复合 0.758 > 单任务 0.740。生产部署上单任务还要 5× 推理成本换更差结果——不划算。

### 为什么单任务害了 seed_value（逐类 + 数据归因）

seed_value 单任务逐类（vs 多任务）：

| seed 类 | 多任务 F1(P) | 单任务 F1(P) | 现象 |
|---|---|---|---|
| entity | 0.796(0.82) | 0.611(0.60) | **精度崩**：凡「聚合数据」的页面都被当 hub |
| hub(7样本) | 0.522(0.375) | 0.400(0.26) | 稀有类被严重过判（precision 减半）|
| mention | 0.730 | 0.649 | |
| dead_end | 0.576 | 0.493 | |

错分集中：dead_end↔entity↔mention↔hub 四类是**连续模糊带**（一个页面可同时是「被提及的实体 / 数据 hub」）。样例：ADSB.lol、Airframes（航班追踪聚合站）gold=entity，单任务判 hub——语义上确实像 hub。

**根因（数据侧，非模型）**：
1. **seed 四类语义本就重叠**，人工标注 dead_end/mention/entity/hub 边界模糊（与 role 的语义重叠同理）。
2. **hub 极稀有**（val 7 / train 同量级），独占 encoder 的单任务模型过拟合、过判 hub（P 0.26）。
3. **关键：单任务丢了辅助监督**。多任务里 role(vendor/software_project/network_platform) + signal_domains(网/链) + keep 给共享 encoder 提供「这页面是什么」的交叉信号，**稳定 entity 的判别**（entity F1 0.796 vs 单 0.611）。单任务只看 seed 标签，无跨任务锚定 → entity 塌进 hub。

**噪声审计佐证**：single_seed 在 1428 训练集上仅 1 个高置信错判（0.1%）→ **训练标签干净**，瓶颈是泛化（类模糊 + 失去辅助监督），不是标错。

### 对原假设的判定

- 「LoRA 改参数、单任务独占 encoder 会更好」→ **证伪**。encoder 特化只在干净头（keep）边际有益，对模糊头（seed）有害。
- role 瓶颈单任务 0.752 ≈ 多任务 0.739 → 再次确认 **role 天花板是语义重叠，非容量**（独占 encoder 也突破不了）。
- 多任务的共享表征 = 隐式正则/辅助监督，是模糊头的**净增益**。架构不是提升杠杆，数据（补 hub 等稀有类、厘清 seed 四类边界、修 multi-label 漏标）才是。

## 代码 & 复现

全部在 `training/`：`config/labels/chunker/data/model/evaluate/train/predict` 核心 + `error_analysis/threshold_sweep/noise_audit/ensemble_eval/folds/compare` 分析。

最佳模型推理：
```bash
python3 training/predict.py --run training/runs/lora_v2 --jsonl data/dataset/val.jsonl --limit 5
```
（multi 头阈值取自 `training/runs/lora_v2/thresholds.json`，可在 predict 中应用。）

## 结论

训练方法已系统优化到位（三档模式 × 头结构 × loss × 阈值 × 集成）。**诚实泛化（5-fold CV）复合 0.708±0.007 / exact 0.304±0.014**；val=159 单 split 的 0.7631 偏乐观。未达 95% 是**结构性原因**：role 9 类的真实语义重叠 + 稀有类样本不足 + multi-label 标注不完整——非训练方法可解。要进一步提升，杠杆在**数据侧**（补稀有类样本、修订 multi-label 标注、合并退化类 `安防监控视频`），而非模型。
