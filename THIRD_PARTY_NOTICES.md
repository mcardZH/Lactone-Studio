# Ester Studio（ES）第三方组件、科学数据与本机发行边界

当前软件名称为Ester Studio（ES，原SY-Studio/SciYue）。以下保留原核对时间、当时版本和第三方来源，品牌更新不构成组件重新验收。

核对日期：2026-10-17。本文件记录软件实际依赖、随包许可位置、外部分析程序及科学引用，不为 Ester Studio（ES）选择源码 LICENSE、用户 EULA 或公开分发许可。

SciYue 已有本机 OpenBLAS 实验便携交付。此次以已交付 v0.31.0 的目标 `delivery-receipt.json` 所绑定的实际程序清单，以及当前 `package.json`、`package-lock.json`、`scripts/portable-release-recipe.mjs` 和包装实现核对；后续版本的实际成员仍以该版本最终清单和目标回执为准。本文件以本地建模与输入/结果分析软件为对象；网站展示项目有独立所有权。

## 随包前端与桌面宿主

| 组件及本次锁定版本 | 实际用途 | 上游许可与随包记录 |
|---|---|---|
| React / React DOM 19.3.0 | 前台组件和界面挂载 | [上游 MIT LICENSE](https://github.com/facebook/react/blob/v19.3.0/LICENSE)。分别保留在 `licenses/frontend/react/`、`licenses/frontend/react-dom/`。 |
| Lucide React 1.52.0 | 界面图标 | [上游 LICENSE](https://github.com/lucide-icons/lucide/blob/1.52.0/LICENSE)包含 ISC 声明及所列 Feather 衍生图标的 MIT 声明；保留完整文件，不只摘取 ISC 标题。随包位于 `licenses/frontend/lucide-react/`。 |
| Kekule.js 1.0.4 | 二维化学编辑、连接表读写及浏览器化学桥 | 锁定 npm 包内 LICENSE 为 MIT，版权 Chen Jiang；[上游原 LICENSE](https://github.com/partridgejiang/Kekule.js/blob/master/LICENSE)供来源核对。随包保留 `licenses/frontend/kekule/` 和 `runtime/resources/app/dist/chemistry/KEKULE-LICENSE.txt`。 |
| 3Dmol.js 2.5.5 | 三维结构、原子选择和科学图层显示 | [上游原 LICENSE](https://github.com/3dmol/3Dmol.js/blob/2.5.5/LICENSE)声明 BSD-3-Clause，并保留所含 GLmol、Three.js、jQuery 的原声明。随包保留 `licenses/frontend/3dmol/` 和 `runtime/resources/app/dist/chemistry/3DMOL-LICENSE.txt`。 |
| Open Babel 浏览器 WASM，实际内核 3.1.0 | 锁定 Kekule 包附带的 JS/WASM/data 化学内核 | [Open Babel 3.1.0 COPYING](https://github.com/openbabel/openbabel/blob/openbabel-3-1-0/COPYING)为 GPL v2 文本，不由 Kekule 的 MIT 许可覆盖。编译桥来源为 [cheminfo-to-web](https://github.com/partridgejiang/cheminfo-to-web)。许可原件由 `src/data/licenses/OPENBABEL-COPYING.txt` 经资源准备脚本进入 `runtime/resources/app/dist/chemistry/`；本项目未声称重编了该 WASM。 |
| Electron 44.7.0 及其运行时闭包 | Windows 桌面宿主、窗口和本地 IPC | [Electron 原 LICENSE](https://github.com/electron/electron/blob/v44.7.0/LICENSE)为 MIT；Chromium、Node.js 及其它内含组件保留各自声明，不能统一写成 MIT。实际包保留 `licenses/electron/LICENSE`、`licenses/chromium/LICENSES.chromium.html`。 |

前端包版本由锁文件约束；包装器从实际安装包收集原 LICENSE/COPYING/NOTICE。`scripts/prepare-chemistry.mjs` 从锁定依赖准备本地资源，`public/chemistry/` 是生成目录，原始版权及许可文件随资源复制。上表说明不替代这些完整原件，也不把上游主分支页面冒充锁定包的字节身份。

## 随包原生化学与数学运行时

便携包中的化学引擎使用冻结 Python 运行时，不要求用户另装开发机的 Conda 环境。本次已验来源中的 Python 为 3.12.13，主要科学库如下；后续原生构建变更按新的来源闭包和回执更新。

| 组件及已验来源版本 | 用途/许可来源 |
|---|---|
| RDKit 2025.3.6 | 结构与化学图处理；[对应版本 BSD-3-Clause 原许可](https://github.com/rdkit/rdkit/blob/Release_2025_03_6/license.txt)。内含第三方声明继续保留。 |
| Open Babel 3.1.0，Python wheel 3.1.1.23 | 原生格式与化学处理；保留 wheel 的 GPL v2 LICENSE 和上游 COPYING。与浏览器 WASM 分别记源，不用 wheel 版本替代内核版本。 |
| NumPy 2.4.6 / SciPy 1.17.1 | 数值、线性代数和优化；分别保留 [NumPy 原许可](https://github.com/numpy/numpy/blob/v2.4.6/LICENSE.txt)、[SciPy 原许可](https://github.com/scipy/scipy/blob/v1.17.1/LICENSE.txt)及各自内含子组件声明。 |
| ASE 3.28.0 | 已有原生化学/动力学适配所用依赖；[原 LICENSE](https://gitlab.com/ase/ase/-/blob/3.28.0/LICENSE)声明 LGPL-2.1-or-later，同时保留相应 COPYING/COPYING.LESSER。 |
| OpenBLAS / threadpoolctl 3.6.0 | 数学运行时及线程信息；[OpenBLAS 原许可](https://github.com/OpenMathLib/OpenBLAS/blob/develop/LICENSE)、[threadpoolctl 原许可](https://github.com/joblib/threadpoolctl/blob/3.6.0/LICENSE)。NumPy/SciPy wheel 内实际库、ABI 和版本以绑定的原生来源及运行诊断为准，不按系统 PATH 猜测。 |
| Python / PyInstaller bootloader 与运行时支持 | 保留 [Python 许可及历史](https://docs.python.org/3.12/license.html)、[PyInstaller 原 COPYING](https://github.com/pyinstaller/pyinstaller/blob/v6.22.3/COPYING.txt)中的 bootloader 例外及其它运行时模块声明；构建工具身份不等于用户须自行安装该工具。 |

上述原件、Python/wheel 元数据以及实际带入的系统支持库声明位于 `runtime/resources/chemistry/licenses/` 和相应 `_internal/*dist-info/`。其中保留的 Conda/构建来源声明不表示每个被提到的库都作为当前数学后端运行；实际成员及加载库由该包的 manifest/原生证据判断。本说明不是完整 SBOM，也没有重新核发原生依赖的公开分发许可。

便携包另含 xTB 6.7.1pre Windows x64 运行时及参数。来源为 [xTB v6.7.1 官方发布](https://github.com/grimme-lab/xtb/releases/tag/v6.7.1)，原项目保留 [COPYING](https://github.com/grimme-lab/xtb/blob/v6.7.1/COPYING)及 [COPYING.LESSER](https://github.com/grimme-lab/xtb/blob/v6.7.1/COPYING.LESSER)。实际二进制还带有 ddCOSMO、json-fortran、Intel OpenMP 和 Microsoft VC runtime 等声明，保存在 `runtime/resources/xtb/licenses/`；其精确来源和许可状态见同目录上级的 `runtime.json`。现有记录明确 `publicRedistributionReviewed=false`、`distributionLicenseReady=false`，不将 xTB 的顶层许可推成该 Windows 二进制全部依赖的分发结论。

Open Babel 的 GPL、ASE/xTB 的 LGPL、各二进制链接库和参数文件须按实际组合分别处理。许可文件已被保存，不等于相应源码、构建/重链接材料和其它适用要求都已完成；独立进程边界本身也不代替这项核对。

## 用户提供的 Multiwfn

Multiwfn 是 BYO（用户自行取得并提供）的本机分析后端，不随 Ester Studio 便携包分发，不附其可执行文件、源码包或手册。用户在界面选择本机 `Multiwfn.exe` 或所在目录；Ester Studio 保留该显式路径，通过自有工作进程调用，读取其实际版本与运行反馈。轨道、电荷/键级等波函数分析及表面分析依各自可用输入和已实现能力消费它，不因存在这个程序就宣称所有 Multiwfn 菜单均已接入。

资源适配读取用户的配置并在任务目录生成有效设置，不覆盖原程序目录的 `settings.ini`。线程/内存预算和输出归属按任务限制；菜单流、失败/取消和生成文件属于相应计算记录。这里的 BYO 描述不授予 Multiwfn 的再分发或商用权，也不替用户接受其当版条款。

获取程序与引用要求以 [Multiwfn 官方网站](http://sobereva.com/multiwfn/)及用户所用发行包中的 `How to cite Multiwfn.pdf` 为准；作者的[官方 Quick Start](https://sobereva.com/multiwfn/misc/Multiwfn%20quick%20start.pdf)也指向该引用文件。使用 Multiwfn 产生科研结果时，应引用程序及实际使用方法的原始文献。通用程序文献为：

1. Tian Lu, Feiwu Chen. *Multiwfn: A multifunctional wavefunction analyzer.* Journal of Computational Chemistry **33**, 580–592 (2012). [DOI: 10.1002/jcc.22885](https://doi.org/10.1002/jcc.22885)。
2. Tian Lu. *A comprehensive electron wavefunction analysis toolbox for chemists, Multiwfn.* The Journal of Chemical Physics **161**, 082503 (2024). [DOI: 10.1063/5.0216272](https://doi.org/10.1063/5.0216272)。

以上是对上游工作的明确致谢和引用入口，不把 Ester Studio 写成 Multiwfn 作者、替代品或获其背书的发行版。Gaussian、ORCA 结果读取与输入生成功能也不意味着随包包含这些上游计算程序或其授权。

## 科学数据与来源

| 数据 | 当前使用及保留边界 |
|---|---|
| [Basis Set Exchange](https://www.basissetexchange.org/) | `src/data/basis-counts.json` 逐基组记录 API 来源和版本，用于收缩壳层计数、元素覆盖和输入核对。BSE 软件的[原许可](https://github.com/MolSSI-BSE/basis_set_exchange/blob/master/LICENSE)不自动替代各基组数据和原始文献的引用要求。 |
| Truhlar ma-TZVP.gbs | `src/data/ma-def2-tzvp.json` 保存 [作者网站原始来源](https://comp.chem.umn.edu/basissets/ma-TZVP.gbs)及既有原始数据身份，用于 ma-def2-TZVP 基组/ECP；保留数据自身条款和原始基组文献，不套用工具代码许可。 |
| pymatgen / pymatgen-core 空间群操作表 | `src/data/cif-space-groups.json` 保留 2026.5.4/2026.5.18 来源、[固定源码链接](https://github.com/materialsproject/pymatgen-core/blob/v2026.5.18/src/pymatgen/symmetry/groups.py)、[MIT 声明](https://github.com/materialsproject/pymatgen-core/blob/v2026.5.18/LICENSE)和 Marc De Graef 致谢。只消费显式指定空间群的操作数据，不在浏览器运行 pymatgen，也不因此宣称实现了自动对称性识别。 |
| CIAAW 标准原子量 | `src/data/atomic-weights.json` 注明 [CIAAW 2024 abridged 表](https://ciaaw.org/abridged-atomic-weights.htm)，用于普通组成的标准原子量，不冒精确同位素质量。 |
| Gaussian / ORCA 溶剂及参数表 | `src/data/solvents-library.json` 保存字段来源和适用版本；源数值与软件代码许可分别判断。私有手册原文及项目样本不因该索引进入公开文档或运行包。 |
| PET-OMol-S 1.0.0 与 PET-MAD-1.6 S | Lab-COSMO 按 BSD-3-Clause 发布。两件权重均在用户选择时下载到其 NET 权重目录，发行程序只含下载清单与许可说明。Hugging Face 官方固定修订与 hf-mirror.net 镜像使用相同字节数和 SHA-256 校验。见 [PET-OMol-S](https://huggingface.co/lab-cosmo/upet/blob/d70dab0dac037efdfd10835ff228fd69877ebdc8/models/pet-omol-s-v1.0.0.ckpt)、[PET-MAD-1.6 S](https://huggingface.co/lab-cosmo/upet/blob/06774bd774562c6f801024f380c5af3026c66b60/models/pet-mad-s-v1.6.0.ckpt) 和 [UPET 许可](https://github.com/lab-cosmo/upet/blob/v0.3.1/LICENSE)。 |

基组、参数、科学方法与程序各有引用对象；缺失数据保持未知，来源说明不扩展软件已验能力。客户原件、科学测试库、私有手册、会话和本机配置均不属于第三方公开分发素材。

## 开发工具与本机实验边界

TypeScript、Vite、Vitest、Playwright、ESLint、Prettier 等由当前 lock 固定，属于构建/开发/验收工具；它们不是因为出现在 devDependencies 就一概进入用户运行包。Electron 虽列在 devDependencies，实际宿主仍随包。是否带入工具运行时代码、启动器或相关声明，按最终成员而非依赖分类名称判断。

当前已验便携链保留顶层入口、`runtime/`、`licenses/` 和简短说明；用户状态与目标交付回执在 runtime 内。现有接受范围是本机 Windows/OpenBLAS 实验试用，保留已记录的 offload DLL 警告，不将其扩大为干净 Windows、跨 CPU、全部依赖动态闭包或完整科学矩阵均通过。公共源码许可、EULA、公开/商用分发、对应源码和数据权利审查仍须按实际目标另行作出决定；本文件不代签这些结论。
