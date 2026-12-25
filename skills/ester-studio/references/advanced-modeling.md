# 高级建模

## 从晶体到实际表面或缺陷

从已有 CIF、随包库或外部工具的结构开始。需要建空位或替位时，先按所需浓度和周期尺寸扩胞，再在派生模型用 `model_read` 定位实际复制位置及原子 ID，通过 `model_edit` 删除或替换。在保留晶胞的周期格式中交付，构型另作独立模型。外部已完成扩胞、切面或缺陷构造时，导入实际产物后可直接接摆放、约束、优化和导出。

以从 Cu 体相取 (111) 表面为例，先确认晶胞和轴向。若终止层会影响化学组成或比较，对实际源调用 `model_crystal_inspect({modelRef,operation:"slab-terminations",parameters:{miller:[1,1,1]}})`。选定合适终止层后，在实际源视口调用原生切面。已确定参数时可直接应用，需要对照时先预览：

    model_transform({
      modelRef, expectedRevision, action:"preview",
      transform:{type:"crystal",operation:"slab",
        parameters:{miller:[1,1,1],thicknessMode:"angstrom",
          thickness:10,repeat:[2,2],vacuum:15}}
    })

厚度和真空只是初始模型示例。按预览回执的 `product` 和 `crystal` 检查层数、实际厚度、终止元素和晶胞。选定后带源模型的 `expectedRevision` 与同一个 `previewRef` 调用 `model_transform` 的 `action:"apply"`。源或帧变化后重新预览。需要指定层位时传选中的 termination，连续区间按当前原生参数用 start 和保留厚度。repeat 是面内重复数。vacuum 给两侧总厚度，position 是下侧真空，省略时通常居中。沿回执实际 `modelRef` 继续，为比较几个 CO 吸附初始位点，可保留相同表面并分别摆放 CO，按任务冻结深层原子。

## 晶胞和变换的归属

普通模型 assign-cell 或 edit-cell 通常原位生效。分轴调整用 cartesian 保留位置、stretch 沿该轴拉伸。转原胞／常规胞、P1、理想化、扩胞、切面及多数几何变换会派生模型。可用原生工具回卷、改轴序、整理跨胞片段，或使用 finite-cluster 选择是否保留晶胞。把派生结果交给后续操作时读回实际晶胞、周期轴和原子 ID。涉及原子对应时，可在变换时选择 `includeAtomMapping:true`，也可用 `model_derivation` 按 `sourceAtomIds` 查询派生关系。

只读晶体检查可对指定普通模型执行。`model_transform` 的派生操作使用活动源视口，其他源先用 `es_show` 定位。普通模型的原位晶胞编辑可选择 `presentation:"background"` 保留当前页。需要平移、旋转、镜像、裁剪或对齐时选 `model_transform`，也可在现有模型用 `model_edit` 对指定原子组做原位几何编辑。旋转中心、旋转轴或镜面可分别使用原子的稳定 ID（`pivotAtomId`、`axisAtomIds`、`planeAtomIds`）。有实际坐标参考时也可以直接传数值向量。只改变观看方向用 [视角工具](visualization.md)。需要比较表面位置或朝向时再看原生预览或实际视口图。

## 指尖建模与受控形变

在所属模型打开 **高级建模 → 指尖建模**。用 `es_fingertip_read({modelRef})` 取 `target`、`configurationRevision` 和原生卡片。修改配置、开始计算或开始拖动时原样传 `target`，用 `expectedConfigurationRevision` 指定所读的配置版本。用 `model_read` 取稳定原子 ID，并在基础设置核对计算级别及电子态。

- 在初始模型或快照上，用 `edit:{type:"add-card",mode:"md"}` 或 `mode:"optimize"` 建立空白卡。读回完整卡后用 `edit:{type:"edit-card",card}` 编辑，保留已有组及对象的稳定 ID。用 `edit-finger` 更新指尖设置及其静态边界、锚点弹簧和内坐标有限势。早期客户端仍可传 `preset`。
- `groups` 定义加载组。`loads` 引用组 ID，`constant` 的整组施力单位为 pN，`displacement` 的 `target` 是带符号位移（Å）。MD 的 `ramp` 单位为 ps，分别给恒力移除时间和指定目标到达时间。`walls` 的平面偏移、行程、球半径用 Å，`duration` 用 ps，旧墙速用 Å/ps、墙接触力用 pN。锚点和长度用 Å，弹簧和距离内坐标刚度用 eV/Å²，角和二面角内坐标目标用度、刚度用 eV/rad²。晶格像按其原子顺序填写整数三元组。
- MD 温度、时长和记录间隔分别用 K、ps 和 fs。新卡 `integrationStepFs` 默认 2 fs。`hydrogenTreatment` 支持 `mass-4`、`shake-xh`、`natural`。旧卡若读回 `legacyOutputAligned:true` 可以原样携带。步进优化可用 `steps` 指定格数，省略时从最长位移计算。读取实际 `input.card` 与各段回执的 `provenance`。
- 用 `es_fingertip_run({action:"start",target,expectedConfigurationRevision,taskId})` 提交。使用回执的 `wait.arguments` 等待本段，用该轨迹的 `target` 和 `runId` 读取或停止。继续或重算前重新读取轨迹的目标和配置修订，以 `action:"continue"` 从最后有效构型追加一段，或以 `action:"recalculate"` 从原始构型新建轨迹。可选 `card` 须沿该轨迹封存的定义和原生可编辑项。MD 续算的末态复用与初始化方式以该次原生来源为准。
- 用 `edit:{type:"enable-finger",enabled:true}` 打开所属指尖标签。用返回的 `target` 和配置修订，加 `positionAngstrom` 和可选 `atomIds`，调用 `es_fingertip_drag` 的 `action:"start"` 抓取。之后沿回执的 `target`、`runId` 和 `gestureId` 用 `target` 更新笛卡尔目标。`release` 按该手势配置完成松手后的最后一段松弛，`cancel` 请求取消本手势。用释放回执的 `wait.arguments` 等到同一次手势实际结算。选中指尖任务后，`es_fingertip_configure` 的 `undo`、`redo` 沿工作台手势历史回放。

柔性原子约束可用于受控 MD、步进优化和指尖拖动。逐原子软冻结请在弹簧对象显式传入 `mode:"per-atom"`、稳定的 `atoms` 与非负刚度 `stiffness`（eV/Å²）。每个原子独立回到轨迹首次启用该约束时的位置，续算和保存重开沿用同一锚点，新增原子锚在加入时的位置。周期结构按固定晶胞的最小像位移计算。防止整组漂移时使用 `mode:"centroid"` 并提供质量加权质心的空间锚点 `anchor`（Å）。旧弹簧省略模式时沿用质心行为。刚度为零表示无恢复力。
- 松手精修期间可以重新抓取。新手势从当前实际已接收的帧接续，并在上一段停止后提交原生计算。用各自的 `gestureId` 或 `segmentId` 读取两段结果。新建握持和软边界形变每帧默认使用投影 L-BFGS，最多 15 步。握持以 40 ms 起步，按实际求值与松弛步耗时调整软预算。已有步数设置与松手精修设置继续按各自值执行。
- 轨迹读取分页按 `nextOffset`，保留帧的 `index`、`segmentId`、`gestureId`、真实时间或步进横坐标，以及按对象 ID 返回的 `objects` 姿态和指标。用 `action:"set-measurements"` 与 `measurements` 更新轨迹的观测内坐标定义。确切 `frameIndex` 可读取几何，坐标按 `atomIds` 顺序，缺失能量记为 `null`。创建独立可编辑快照时，把等待或读取回执的 `sourceFrame` 原样交给 `es_fingertip_snapshot({target,runId,sourceFrame})`。其 `snapshot` 回执给出新模型身份。兼容名 `es_fingertip_adopt` 调用同一操作，仍用 `adoption` 返回。

指尖软约束按尺寸设置每帧默认值。孤立体系 ≤250、251–500、>500 原子分别使用 TRIC-RFO 5 步、TRIC 8 步、SQNM 6 步。固定晶胞 ≤500 可动原子使用 Exp-BFGS 8 步，更大体系使用 SQNM 6 步。可调整算法与步数，实时 L-BFGS 上限 15 步。硬边界使用 SLSQP。松手精修与 CI-NEB 端点采用普通优化路由，可单独选择优化器。CI-NEB 弦步默认 BoundedBand L-BFGS。
