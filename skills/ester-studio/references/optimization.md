# 普通结构优化

已有可用模型就对它优化。轨迹中的指定几何用原 `frameRef`，优化后复用实际结果。建模中遇到新基团拥挤，也可先优化，再回到派生结构继续编辑。选区优化或其余原子保持时，按实际选区、冻结及 scope 参数提交。

普通预优化的建议起点为 GFN2-xTB。新建分子优化在 ≤250 原子时默认 TRIC-RFO，251–500 原子时默认 TRIC，>500 原子或至少 20 个片段时默认 SQNM。固定晶胞按可动原子数选择，≤500 默认 Exp-BFGS，>500 默认 SQNM。没有既定介质的新结构可从气相开始。用户明确的溶剂、总电荷、自旋多重度与收敛要求优先。已有面板设置且任务允许沿用时，可省略相应参数。明确指定方法时会同步到相应工作台设置，后续手工按钮也使用该值。明确气相时传 solvation:null，ALPB 用原生支持的溶剂。

例如对已经确认电子态、需要气相 GFN2-xTB 的指定帧保留轨迹：

    es_opt_start({
      target:{frameRef},method:"gfn2",optimizer:"lbfgs",
      solvation:null,retainTrajectory:true
    })

只需要优化后的结构时，按任务决定是否保留完整轨迹。结果帧的显式电子态按派生运行保存。普通工作模型显式传入相容 electronic 可更新所属模型。优化后的成键更新沿本次设置，可用 `rebuildBonds` 明确选择。周期模型以本次末帧的坐标、晶胞和实际周期轴按距离与邻居更新连接，并保留跨胞晶格像。GFN2-xTB 仍可按工具支持范围用于周期能量或几何优化。

核对已报告的科学键级时，按实际帧和来源读回。例如有限分子 GFN2 末帧可在 `es_run_read` 查看 `actual.finalBondOrders`。`sourceField:"wbo"` 沿既有键级格式。若回执另列 `providerSourceField:"libxtb:xtb_getBondOrders"`，本次从常驻计算结果读取键级。静默运行以原生 SCC 状态及有限的能量和梯度为依据，迭代轮数按实际报告填写。

用户选用 NET 时，从[神经网络势](neural-potentials.md)按体系核对 `net_models` 的实际权重、模型头、q/M 和设备。把明确的模型 ID 传给 `es_opt_start` 的 `method`。

周期结构默认固定晶胞。用户要求优化晶格时，给 `es_opt_start` 传 `cellOpt:{enabled:true,preset:"lengths_only",targetPressureGpa:0}`。全放开用 `full`，表面面内松弛用 `slab_inplane` 固定真空轴。使用周期 GFN1/2、PET-MAD-1.6 XS/S 或其他当前支持解析应力的模型。冻结原子保持分数坐标。按同一运行的 `fmaxEvAng` 和 `smaxGpa` 核对力与活动应力是否收敛，按实际帧的晶胞和体积续算或导出。

以实际 `runId` 向 `es_run_read` 或 `es_run_wait` 查询方法、终态及结果。未收敛时根据实际能量、梯度、步骤和可用几何判断是否接续。需用轨迹时，从回执或 `es_targets({kind:"collection",query:runId})` 定位实际集合，再选择所需末帧或其他有效帧。继续出图、生成输入或做波函数时，沿实际几何和来源。
