# NET runtime in Ester Studio 2.2.2

The Windows x64 application includes the NET setup and model import interface. The runtime environment and weights are acquired separately. The installation receipt and component lock give the exact package versions, files, sources and SHA-256 values for the requested device. Compatible shared components, including PyTorch, can serve multiple providers in one installation. Earlier portable installations can retain compatible copies of their runtime and weights. The core application also includes [adapted PET and AnySolv source and its original notices](NET-CORE-ADAPTATIONS.md).

## On-demand checkpoints

| Checkpoint | Publisher's license | Publisher's source |
| --- | --- | --- |
| AIMNet2 wB97M-D3 member 0 | MIT | [Model card](https://huggingface.co/isayevlab/aimnet2-wb97m-d3) · [Published file](https://storage.googleapis.com/aimnetcentral/aimnet2v2/AIMNet2/aimnet2_wb97m_d3_0.pt) |
| AIMNet2 NSE member 0 | MIT | [Model card](https://huggingface.co/isayevlab/aimnet2-nse) · [Published file](https://storage.googleapis.com/aimnetcentral/aimnet2v2/AIMNet2NSE/aimnet2nse_wb97m_0.pt) |
| AIMNet2-rxn member 0 | MIT | [Model card](https://huggingface.co/isayevlab/aimnet2-rxn) · [Published file](https://storage.googleapis.com/aimnetcentral/aimnet2v2/AIMNet2rxn/aimnet2_rxn_0.pt) |
| OrbMol-v2, teqabfhg, 2026-05-23 | Apache-2.0 | [Pinned publisher revision](https://huggingface.co/Orbital-Materials/orbmol-v2/tree/525a046f7959a6f61730c3ba9cd3afe24c4b1af9) · [Publisher S3 copy](https://orbitalmaterials-public-models.s3.us-west-1.amazonaws.com/forcefields/orbmol-v2-teqabfhg-20260523.ckpt) |
| ORB-v3 Conservative OMat | Apache-2.0 | [Model and weights](https://github.com/orbital-materials/orb-models/blob/main/MODELS.md) · [License scope](https://github.com/orbital-materials/orb-models#license) |
| PET-MAD-1.6 XS | BSD-3-Clause | [Pinned checkpoint collection](https://huggingface.co/lab-cosmo/upet/tree/c6c1b881df213680ea946953510f6d4ae5ea43c7/models) · [UPET release](https://pypi.org/project/upet/0.3.1/) · [UPET license](https://github.com/lab-cosmo/upet/blob/main/LICENSE) |
| PET-OMol-S 1.0.0 and PET-MAD-1.6 S | BSD-3-Clause ([license text](NET-CORE/upet-0.3.1-LICENSE.txt)) | [Pinned PET-OMol-S checkpoint](https://huggingface.co/lab-cosmo/upet/blob/d70dab0dac037efdfd10835ff228fd69877ebdc8/models/pet-omol-s-v1.0.0.ckpt) · [Pinned PET-MAD-1.6 S checkpoint](https://huggingface.co/lab-cosmo/upet/blob/06774bd774562c6f801024f380c5af3026c66b60/models/pet-mad-s-v1.6.0.ckpt) |
| AnySolv Compact, model_compact.pt | Included in the publisher's PyPI wheel. MIT applies to the inference code. | [Publisher wheel and Compact checkpoint](https://pypi.org/project/anysolv/0.1.0/) · [Publisher source and license](https://github.com/Ant-on-knee/anysolv) |

AIMNet2-auto shares the general and NSE weights. AnySolv Compact is a separate solvation component. The NET catalog inventories the supported checkpoint identities and sources.

MACE-POLAR-1-M and MACE-MH-1 come from the user's local copies of the official downloads. Both weights carry the publishers' [Academic Software License](https://github.com/gabor1/ASL/blob/main/ASL.md) with academic, non-commercial terms. The imported MACE-MH-1 file serves the OMat PBE and OC20 heads. [MACE-POLAR-1 release](https://github.com/ACEsuit/mace-foundations/releases/tag/mace_polar_1) · [MACE-MH-1 release](https://github.com/ACEsuit/mace-foundations/releases/tag/mace_mh_1)

The MH-1 import also recognizes the publisher's pinned Hugging Face serialization. ES checks the original file's size and SHA-256 for either distribution. The academic license applies to both files. [Publisher revision](https://huggingface.co/mace-foundations/mace-mh-1/tree/95fc198fe533fd351b4b74bd0fdbdc6c10a2dddd)

## Runtime packages

The Windows CPU recipe uses the conda-forge CPU build of Warp 1.19.0. Its archive SHA-256 is `487826452c524c581d13266b87d9f73ac7032ddc9cbf28cb1b155abec1164321`. Its ten license files are installed under `warp_lang-1.19.0.dist-info/licenses/`. The GPU recipe uses NVIDIA's CUDA 12 build. [CPU distribution](https://anaconda.org/conda-forge/warp-lang) · [Warp source and license](https://github.com/NVIDIA/warp/tree/v1.19.0)

The installation preserves the publisher wheel metadata, licenses and notices where supplied. Consult the corresponding package's `.dist-info` directory in the installed provider or shared environment. The component lock records the exact wheel sources and the installed runtime receipt gives their device-specific identities.

- [AIMNet Central](https://github.com/isayevlab/aimnetcentral) · [Orb Models](https://github.com/orbital-materials/orb-models) · [MACE](https://github.com/ACEsuit/mace/tree/v0.3.17) · [UPET](https://pypi.org/project/upet/0.3.1/) · [AnySolv](https://pypi.org/project/anysolv/0.1.0/).
- PyTorch includes its own and bundled dependencies' terms in its metadata. The Windows CUDA wheel supplies NVIDIA binary members with their accompanying terms. [PyTorch source](https://github.com/pytorch/pytorch/tree/v2.10.0) · [Windows CUDA wheels](https://download.pytorch.org/whl/cu128/torch/) · [CUDA 12.8 EULA](https://docs.nvidia.com/cuda/archive/12.8.1/eula/index.html) · [CUPTI manifest](https://developer.download.nvidia.com/compute/cuda/redist/redistrib_12.8.1.json) · [cuDNN manifest](https://developer.download.nvidia.com/compute/cudnn/redist/redistrib_9.10.2.json).
- CUDA D3 uses NVIDIA ALCHEMI Toolkit-Ops and NVIDIA Warp. Supported CUDA providers share Toolkit-Ops 0.5.0 and Warp 1.19.0 where the component receipt identifies this combination. Warp can also evaluate compatible AnySolv Compact operations. The CUDA components retain both upstream Apache-2.0 notices and the notices supplied for their wheel dependencies. CUDA D3 uses AIMNet Central 0.2.6 coefficient data under its accompanying license. Earlier installations and retained results can identify other library versions. [Toolkit-Ops 0.5.0](https://github.com/NVIDIA/nvalchemi-toolkit-ops/releases/tag/v0.5.0) · [Warp 1.19.0](https://github.com/NVIDIA/warp/releases/tag/v1.19.0) · [AIMNet Central 0.2.6](https://pypi.org/project/aimnet/0.2.6/).

## LGPL libraries and corresponding source

- CPU D3 dynamically loads Simple DFT-D3 1.4.0 from `runtime/resources/chemistry/_internal/libs-dftd3-1.dll`. See the [LGPL-3.0-or-later and GPL terms](native/conda-v039/simple-dftd3/Library/share/licenses/s-dftd3/), [upstream source](https://github.com/dftd3/simple-dftd3/releases/tag/v1.4.0) and the exact Fortran source and build controls in [Component Sources](COMPONENT_SOURCES.json). Replacements use the same filename, Windows x64 C ABI and library API.
- A GPU NET calculation can use the CPU Simple DFT-D3 library for the correction, including the OC20 RPBE-D3(0) recipe. The calculation receipt identifies the correction library and device.
- Δ-ALPB uses the CPU libxtb library for GFN2-xTB with and without ALPB, including when the NET model runs on GPU. The [Component Sources](COMPONENT_SOURCES.json) identify the distributed xTB library and corresponding source.
- NET providers use ASE under LGPL-2.1-or-later. Obtain the original source from the corresponding publisher release listed in the installation record. [ASE releases and source distributions](https://pypi.org/project/ase/#history).

An extracted installation can use compatible replacements of LGPL library members without relinking the application. Close Ester Studio before replacing modules or libraries. The LGPL terms permit modifying the libraries and reverse engineering for debugging those modifications.
