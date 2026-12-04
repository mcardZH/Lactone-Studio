# 格点处理

先连接目标工作台。用 `grid_context({action:"read"})` 取得当前项目及专用格点标签，用 `action:"open"` 打开或定位该标签。后续可传回 `projectRef`、`tabRef` 和 `projectGeneration`，使请求限定在当前回执的项目及标签。项目重开后先重新读取身份。用 `es_capabilities({query:"格点处理"})` 发现工具，按 `action` 查询具体参数。以下 ID 从实际回执取得。

## 准备场

- 用 `es_import({mode:"grid-materials",items:[路径]})` 加入本地结构、波函数、作业文件或 CUBE。原 `mode:"auto"` 仍可导入 CUBE。按文件或原程序确认空间单位后，可传一个成员 `{path:路径,gridCoordinateUnit:"angstrom"}` 或 `"bohr"`。原始场的标量单位未知时保留空值。与原文件内容绑定的有效域进入同一场。
- 用 `grid_materials({action:"sources"})` 查本项目可用的结构帧、波函数、作业文件和已生成场。把同一条回执的 `sourceRef` 与 `sourceRevision` 交给 `action:"add"`。用 `action:"list"` 查看材料 ID、原件、来源和保存状态。用 `select` 选择当前材料，用 `set-visible` 勾选叠加显示。卡片的科学来源由自身的 `materialId` 或 `fieldId`、`mappingId` 指定。明确要求保存方式时用 `set-save-mode`。
- 删除材料前，用 `grid_materials({action:"delete-preview",materialId})` 查看范围。用户明确确认后，用 `action:"delete"`、同一 `materialId`、预览返回的 `confirmationRef` 和 `confirm:true` 提交。仍有合法所有者的共享资产按原引用保留。
- 已生成的后处理场先用 `grid_fields({action:"postprocess"})` 查找，再以 `grid_fields({action:"add",candidateId})` 加入本项目。
- 用 `grid_fields({action:"list"})` 获取当前场册。用 `grid_fields({action:"read",fieldId})` 核对指定场的来源、格点、空间单位、物理量、有效域和数据集。公式使用场别名 `CUBn`，卡片的 `fieldId` 和 `mappingId` 使用场册返回的稳定 ID。

用 `grid_card({action:"create",kind:"generate"})` 新建生成卡。新生成传材料库中的 `materialId` 和显式 `parameters`。从结构先求波函数时，经已打开的专用标签，提交明确的 `xtb` 方法、电荷、多重度、线程和适用的溶剂设置。已有结果帧、结构或旧卡文件可沿原来的 `source` 参数调用。格点标签中的旧生成卡若只记录了结构类型，请从材料库明确指定 `materialId`。以下示例从已加入的波函数材料生成电子密度。

```js
grid_card({
  action: "generate", cardId, expectedRevision,
  materialId,
  parameters: { functions: [{ route: "main5", function: 1 }], grid: { mode: "medium" } }
})
```

用 `grid_context({action:"catalogue"})` 查看与生成卡共用的函数分组、原生入口、参数和产物。自定义入口需要配套原件时，在 `attachmentIds` 中按顺序选择材料。多个独立配方可用 `recipeAttachments` 按 `catalogueId` 绑定各自的材料。需要原子波函数目录的原生入口可传 `{materialId,fileName:"H.wfn",folder:"atomwfn"}`。先用 `grid_materials({action:"attachment-names",attachmentIds})` 取得实际工作路径。已完成的场在 `entries` 中逐项列出。部分成功时按 `errors` 查失败项，已生成的场照常可读。需要沿上次材料和设置重试时，用同一卡片的 `generate` 和 `retry:true`。运行期间用 `grid_card` 的 `read` 取得 `run.executionId`，用它和同一卡片 ID 请求 `stop`。

## 运算、取样和显示

- 通用流程为 `create` 建卡、`update` 编辑、`run` 执行。传 `expectedRevision` 使用先前核对过的卡片修订。卡片和引用的平面、直线可用 `read` 查看。
- 公式卡 `kind:"math"` 使用 `patch:{formula:"CUB1-CUB2",resolution:"fine",resultName:"差值"}`。要按确切网格重采样，可用单场公式并传 `referenceGridId`。新结果取得自己的场 ID。两场坐标有差异时按回执用 `register` 配准，原子列表为源文件一基序号。确认两场已共用笛卡尔坐标后才设置 `sameFrame:true`。
- 直线剖面用 `line`、`pitch`、`lineRange` 分别设置笛卡尔端点、取样间距和沿当前方向的起止位置，均使用 Å。用 `lineCoordinateUnit` 为结果横轴和导出选择 Å 或 bohr。取用平面法向时使用 `grid_card({action:"line-plane",cardId,planeId,expectedRevision})`。从同项目切片或投影卡的 `read` 取得 `plane.id`。默认取用一次，传 `followPlane:true` 使直线跟随该平面，传 `planeId:null` 断开并保留上次有效直线。
- 平面切片和厚度投影各自在 `plane` 内设置 `xRange:[下限,上限]` 和 `yRange:[下限,上限]`，范围、偏移、间距与 `plane.coordinateUnit` 一致。未填某轴范围时沿用该轴以零为中心的宽或高。投影的 `thickness` 始终以 Å 输入。新投影卡的平均默认计入盒外零值，也可显式选择仅有效厚度。跨胞取样要提交已核对的晶胞矢量、周期轴和来源依据。
- 晶胞平均和积分用 `axis` 选择晶轴、`coordinate` 选择距离或分数坐标、`averageUnit` 指定层距和面积积分所用长度单位。直线剖面、切片和投影用 `snapMode:"atom"` 开启原子磁吸，传 `"off"` 关闭。直线拖动会平移取样线到目标原子，新进入的原子可以接管重叠区中的吸附。旧直线的 `"bond"` 和 `"both"` 按 `"atom"` 接续。
- 三维卡包括单场等值面 `surface` 和双场着色 `mapped`。双场着色通过 `fieldId` 指定形状场，通过 `mappingId` 指定取色场，可用 `appearancePreset` 选择共享色阶和材质，首次使用 ESP 默认样式。`mappingColors` 自定义低、中、高三色，`mappingRange`、`reverse`、`zeroCentered` 控制取色，`colorbarLayout` 控制显示与导出的色尺布局。单场也可应用 `appearancePreset`，等值面材质可用 `finish` 设置。用 `run` 准备显示，再用 `select` 打开格点处理页面。已完成的等值面可用 `set-overlay` 设为 3D 叠加，右侧 2D 图跟随当前卡。只想选卡时设置 `presentation:"background"`。实际视口结果可用时，`grid_result.viewport` 返回对应等值面的统计、实际色尺或渲染状态。表面统计的面积为 Å²，取色量保持原单位。
- 旧项目的点云卡随项目保存。对旧卡 ID 发起活动操作时，`grid_card_retired` 提示该入口已退役，可继续从 `grid_fields` 读取来源 CUB。
- 双场着色的 `colorbarLayout` 中，`x`、`y` 为色尺中心在画面中的比例坐标，`length` 为相对当前方向的长度。`numberFormat:{mode:"decimal",digits:0}` 可显示整数。更新 `mappingColors` 或 `colorbarLayout` 后，可沿当前 `resultId` 在 `grid_result.result.display` 回读。颜色与布局随项目保存。

## CUB 几何变换和累计积分

- `kind:"rigid"` 对应「CUB 几何变换」。用 `fieldId` 指定待移动场，`mappingId` 指定叠合参考场。在材料库勾选两场，或分别用 `grid_materials({action:"set-visible",materialId,visible:true})`，即可在打开变换卡时同时查看两场并区分角色。
- 用 `grid_card({action:"rigid-transform",cardId,expectedRevision,transform})` 更新预览。`transform` 可传 `{kind:"translate",deltaAngstrom:[ΔX,ΔY,ΔZ]}`、`{kind:"matrix",matrix:[[r11,r12,r13],[r21,r22,r23],[r31,r32,r33]]}` 或 `{kind:"axis-angle",axis:[x,y,z],degrees:角度}`。平移以 Å 计。旋转作用在待移动场的当前位姿上，使用当前结构几何中心。CUB 无原子时使用格点盒中心。传入矩阵须正交且行列式为 +1。
- 按原子叠合时用 `rigid-fit` 传 `sourceIndices` 和 `targetIndices`，给出等量且至少三对非共线的原子。两列分别按各自 CUB 文件中从 1 起的原始序号升序排序，再逐项配对。选择前核对相对顺序，优先选 4 个分布充分的对应原子。查看回执中 `rigid.sourceIndices` 和 `rigid.targetIndices` 的实际配对，以及 `rigid.fit` 的 RMSD 和最大偏差。拟合写入 `rigid.pose`，此时原文件仍可按各自身份读取。
- 已有明确的绝对位姿时，可用 `update` 提交 `rigid.pose` 的 3 × 3 正交旋转矩阵及 `translationAngstrom`。核对预览后用 `run` 生成独立 CUB。新场获得自己的场 ID，并在当前卡继续显示时接替待移动场的勾选。
- 累计曲线复用 `kind:"average"`。在 `patch.cumulative.direction` 可选 `axis`（世界 XYZ）、`cell`（晶胞面法向）、`atoms`（有序两原子）、`line-fit`、`plane-fit`、`principal`（0/1/2 对应长轴、中轴、短轴）、`vector` 或 `plane`（现有切面 ID）。各方向可用 `flip:true` 翻转。按需给 `from`、`to`、`step`、`reference` 和 `coordinateUnit`。未填区间及步长时沿实际格点范围和间距，未填参考位置时从区间起点累计。传 `cumulative:null` 恢复普通晶胞平均卡。

## 删除与旧项目

- 卡片永久删除前先用 `grid_card({action:"delete-preview",cardId})`。清空本项目的格点工作台先用 `grid_context({action:"clear-preview"})`。用户明确确认后，以同一项目和标签身份提交 `delete` 或 `clear`，并带回 `confirmationRef` 与 `confirm:true`。涉及的运行按预览所列身份实际停止后再移除所属结果。范围变化时重新预览和确认。
- 旧 `recycle` 与 `restore` 返回 `grid_recycle_retired`。可用 `includeRecycled:true` 查看已保存的旧回收记录，然后明确预览删除或清空。已保存的 `region`、`basin` 和 `topology` 卡可以读取和导出原结果，`readOnly:true` 表示其历史身份。当前版本只开放现行卡型的新建和执行。

## 读取产物

沿 `run` 或 `generate` 回执的 `next` 调用 `grid_result`。它返回派生场的 ID、取样产物或三维显示设置。要读取数值时传 `samples:true`，随后保同一 `resultId`，用回执的 `nextCursor` 接下一页。二维结果返回实际 `xRange` 和 `yRange`，按平面横轴优先排列，每行附 `u`、`v`。`coverage` 是已知样值的覆盖比例，`outside` 是源几何范围外的比例。物理格点范围外按 0 绘图和导出，覆盖仍记录为域外。域内不可用样值用 `null` 表示。编辑卡片后旧产物可读，`stale` 表示其来自较早修订。若取样资产无法读取，`unavailable` 回执保留对应的 `resultId`。场结果带 `summaryUnavailable:true` 时，仍可用返回的场 ID 读已保留的 CUB。

该取样结果已有可用的原生图时，沿回执的 `next` 用 `plot_read` 核对图对象、修订与导出格式。按回执调用 `plot_edit` 修改标题、轴名和标注，或用 `plot_configure` 修改画布、色尺等该图支持的设置。二维热图使用线性色尺。卡片的 `colorScale` 可选 `auto`、`blue-white-red`、`green`、`viridis`、`navy-white-burgundy` 或 `vesta`。用 `plot_export` 导出 PNG、SVG 或图上支持的取样表格式。取样表保实际坐标、样值、单位和覆盖率。保存编辑后的图用工作台的项目保存操作。

图的 `plot_read` 回执提供 `selection` 设置时，可用 `plot_configure` 和 `{action:"clear"}` 清除当前曲线选点。读取二维实际色带、范围和插值方式时，传 `includeMetadata:true` 查看 `metadata.colorMapping`。

定量结果的 `kind` 为 `quantitative`，`analysis` 标明 `region`、`charge`、`basin` 或 `topology`。默认返回汇总和 `tables` 中的分区及总行数。用 `samples:true` 取数值行，可按 `part` 选择 `histogram`（区域直方）、`samples`（累计样点）、`basins`（盆区）、`slice-labels`（切片编号）或 `points`（临界点）。拓扑先读 `part:"paths"` 取键径 ID、端点和样点数，再用 `part:"path-points"`、`pathId` 读取指定键径。后续分页沿当前 `resultId`、分区、必要的 `pathId` 和 `page.nextCursor` 接续。原生图已经打开时，定量回执的 `plots` 逐图提供 `plot_read` 配方，沿同一图对象可用 `plot_export`。
