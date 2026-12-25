# 神经网络势

先用 `net_models({})` 查当前窗口的原生目录。在 `models[].methods[].id` 找计算入口，在对应资产行查文件、SHA-256、`status` 和请求设备的 `runtimeDevices.cpu` 或 `runtimeDevices.gpu`。模型适用性按结构周期性、元素、总电荷与多重度、方法头和本次目标共同判断。

| 体系或目标 | 方法 ID | 使用范围 |
| --- | --- | --- |
| 非周期闭壳层有机体系 | `aimnet2-wb97m-d3` | AIMNet2 通用，原生 D3(BJ)。 |
| 非周期开壳层有机体系 | `aimnet2-nse` | 按确认的总电荷与固定多重度求值。 |
| 中性闭壳层 CHNO 分子反应 | `aimnet2-rxn` | 保持该反应权重的原生求值配方。 |
| 按分子实际多重度分流 | `aimnet2-auto` | 单重态用通用权重，其余获准电子态用 NSE。按实际分流核对权重和设备。 |
| 非周期离子、非共价复合物、配合物及金属簇与有机物的整体系筛选 | `orbmol-v2` | 沿含 VV10 的训练参考。 |
| 无机材料 | `orb-v3-omat` | 固定晶胞，默认 PBE-D3(BJ)。 |
| 分子晶体 | `mace-polar-1-m` | 固定晶胞，沿含 VV10 的训练参考。 |
| 材料、表面和框架 | `mace-mh1-omat-pbe` | 固定晶胞，`omat_pbe` 头，默认 PBE-D3(BJ)。 |
| 表面 | `mace-mh1-oc20` | 固定晶胞，`oc20_usemppbe` 头，默认 RPBE-D3(0)。可在支持的 GPU 上运行模型，色散由 CPU 计算。 |
| 适用的固定晶胞或非周期中性闭壳层体系 | `pet-mad-1.6-xs` | XS 1.6.0 权重，默认 r²SCAN-D3(BJ)。 |
| 体相、表面、界面或非周期中性闭壳层体系 | `pet-mad-1.6-s` | 可选 S 1.6.0 权重，默认 r²SCAN-D3(BJ)。 |
| 孤立分子、离子或自由基 | `pet-omol-s` | OMol25 ωB97M-V 权重，使用总电荷和自旋多重度。训练含 VV10，保持外加 D3 关闭。 |

## 周期边界

固定晶胞 NET 计算要求先确认真实周期轴。对于具有完整晶胞的一维链或二维表面，ES 保留建模、成键、折回、轨迹与结构导出的原周期轴。NET 与适用的外加 D3 使用原晶胞按 XYZ 三向周期求值，不补真空，不排除镜像。检查开放方向的间隔，吸附、脱附或长距离扫描时尤其要核对各帧的镜像影响。该近似不授权放开真空轴变胞。读取本次结果的 `netRuntime.sourcePeriodicBoundaryFlags`（来源）和 `netRuntime.periodicBoundaryFlags`（实际求值）。旧回执缺项按未知处理，不从当前设置反推。

二维表面默认固定晶胞。已确认两个周期方向、真空轴垂直于表面、NET 支持解析应力时，可在普通优化中选择零外压面内变晶。例如 a、b 周期且 c 为真空轴时，向 `es_opt_start` 传 `cellOpt:{enabled:true,preset:"slab_inplane",vacuumAxis:"c",targetPressureGpa:0}`，允许面内夹角变化。要保持夹角、仅改面内边长，传 `cellOpt:{enabled:true,preset:"lengths_only",fixAxes:["c"],targetPressureGpa:0}`。轴名指晶格矢量。两种方式都固定真空轴，冻结原子保持分数坐标。应力仍按含真空的三维晶胞体积归一。不要把它当作二维面应力，比较不同真空厚度时请核对收敛阈值。

## 安装与设备

- 程序、NET 运行环境和模型权重分别管理。用 `settings_show({page:"tools",section:"net",assetId})` 打开原生详情，由用户在设置中确认环境安装、权重下载及临时下载清理。兼容的运行组件可在同一安装中复用。
- 现役权重可从本地导入，文件可保留原名。用 `net_models` 确认 assetId 和 version，再将用户授权的绝对文件路径交给 `net_model_import`。ES 以官方字节数及 SHA-256 验证。提供在线权重的模型可在设置页下载或复制单文件直链，Hugging Face 权重可选择国内镜像。两份 MACE 权重沿发布方许可手动取得，MH-1 两个头共用一个文件。运行环境按设备分别启用，多模型任务可并发，取消只作用于选定模型、设备和组件。
- Windows GPU 环境使用与 Torch cu128 配套的 NVIDIA Warp CUDA 12 组件。GPU 就绪要求 Torch 与 Warp 均能访问所选设备，安装时会检查 Warp 的实际设备和显存回读。若两者识别结果不一致，按提示检查驱动支持的 CUDA 版本，或选 CPU 继续。同一模型权重可以复用。
- `bundled` 和 `imported` 表示找到了经核对的权重。设备就绪取 `runtimeDevices` 对应标志。AnySolv 另需本机安装相容的 Compact 组件。程序升级用 `settings_show({page:"update"})` 打开桌面设置，由用户确认继续。
- SevenNet Nano、AIMNet2-Pd、QCOF、MOF0-v2、DPA-3.2 Cluster 的已存结果可按原身份读取和引用。新算或续算选择现役方法，明确记录新方法和旧结果来源。

## 色散和溶剂

- 新建计算时，PET-MAD-1.6 XS 和 S 默认开启 r²SCAN-D3(BJ)，ORB-v3 OMat 与 MACE-MH-1 的 `omat_pbe` 头默认开启 PBE-D3(BJ)，MACE-MH-1 的 `oc20_usemppbe` 头默认开启 RPBE-D3(0)。五项的两体与配位数截断半径均默认 20 Å。两体末 2 Å 平滑截断，配位数用硬截断。在计算设置取消勾选对应泛函的 D3 或 D3(BJ)，或调用 `net_dispersion({action:"set",dispersion:{enabled:false}})`，即可关闭工程中后续任务的外加项。单次 MCP 提交使用 `dispersion:{enabled:false,pairCutoffAngstrom:20,coordinationCutoffAngstrom:20}`，两个半径按该任务的实际设置填写。已保存结果按原运行回执读取。GPU 模型的 D3 由程序按实际配方和运行条件在 CPU 或 CUDA 上求值。用同一回执的 `netRuntime.device` 和 `netDispersion.device` 核对模型与色散设备。比较同组结构的能量时使用一致的色散及溶剂设置，记录实际分项及总量。
- 适用的非周期 NET 可选气相、AnySolv Compact 或 Δ-ALPB。AnySolv 对选定模板用同设备计算溶剂增量，其可用元素为底座与 AnySolv 的交集。用 `net_models({includeSolvation:true})` 取模板 ID 和七项原始 SMD 值。用 `solvation:{model:"anysolv",solvent:"water"}` 选模板。自定义介电常数时加上 `descriptors` 数组，复制模板七项并仅修改第五项 ε。
- R02 的 AnySolv 用 FP32 直接距离建立邻接。大体系可采用按空间分区的直接距离路线，按 `netSolvation.neighborMode`、`neighborPrecision` 和 `edgeCount` 核对本次求值。带电体系求梯度走原生 AnySolv FP32。实际使用图时，从 `canonicalGraphReused` 区分首次捕获与重放。从 `netRuntime.netSolvationExecutionMode` 核对这步是否与模型双流重叠。
- 旧版保存的能量和轨迹仍可查看和导出。旧版 GPU 上的长链 OrbMol-v2＋AnySolv 水曾实测到邻接误差。旧结果若要用于能量比较、频率与反应路径判断或科学续算，应在 R02 从原始输入或核实的构型另行提交相应任务。用于比较时，对各结构采用同一新版和配方。沿各自的运行记录区分历史与重算结果。
- Δ-ALPB 用 `solvation:{model:"delta-alpb",solvent:"water"}`。适用的 NET 模型可选 CPU 或 GPU，CPU 上两次 GFN2-xTB 求值使用相同的几何和电子态。将湿、干差加到 NET 气相能量与梯度，实际修正设备取 `netSolvation.correctionDevice`。固定晶胞走气相。清除溶剂时用 `solvation:{model:"none"}`。
- 指尖建模等工程级任务使用 `net_solvation({action:"set",solvation:...})` 修改下一次运行的工程溶剂。用 `net_solvation({})` 回读当前设置。

## 提交与验收

- 单点、普通优化用 `es_singlepoint_start` 和 `es_opt_start`。实时建模 MD 用 `es_md_start`，NET 走 ASE。构象先用 `es_conformer_read({discover:true})` 确认所属结构的采样能力、积分器和设备。在 MD 卡和各级优化分别选择方法和配方。
- PET 支持普通优化、单点、MD、构象及 PES，共用同一模型配方。固定晶胞用 SCAN、CI-NEB、FSM、DE-GSM、RS-P-RFO、Improved Dimer、数值 Hessian/Freq 与 IRC 的原生流程。用 `es_pes_parameters` 查算法，再在 `es_pes_configure` 的 `method` 对象指定方法、设备与适用配方。指尖建模、拉伸与压缩沿所属工程计算级别提交。
- 开始后沿同一回执用 `es_run_wait`、`es_run_read` 或 `es_run_control`。指尖用对应的手势与运行身份。核对实际权重摘要、头、设备、精度、电荷与多重度消费、几何与帧。固定晶胞 PET 保持输出的原始晶胞及坐标。活动 Hessian 用全体系力，位移限活动坐标，频率结论按实际 Hessian 空间给出。
- 判断 GPU 实际采用逐条、合批或回退时，从 `es_run_read.actual` 查 `netRuntime`、`netTransport.gradientBatchWidths` 和 `netCalls.eg`。前两项报告原生模式与已观察到的宽度，后一项是成功返回的 E/G 数。显存紧张时原生会按同一配方调整宽度。可用显存的占位测试与物理同容量显卡的测试分别记录。
