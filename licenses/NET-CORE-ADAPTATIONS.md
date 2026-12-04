# NET code adapted for Ester Studio

The core application distributes the following adapted source. This notice and the accompanying original license texts travel with both the core Windows package and its corresponding source. The [upstream file inventory](NET-CORE-UPSTREAM.json) identifies the releases, source files and SHA-256 digests used to verify attribution.

## FastPET

`desktop/chemistry/pes_net_pet_fast.py` adapts the PET implementation in Metatrain 2026.4.1. The upstream copyright holder is the Laboratory of Computational Science and Modeling. The distribution names the Metatrain developers as its authors. [Metatrain v2026.4.1](https://github.com/metatensor/metatrain/tree/6fd4aff17b7d3eac10cafebe0eef5c8d32c73f11) · [Original BSD 3-Clause license](NET-CORE/metatrain-2026.4.1-LICENSE.txt).

- `_zero_sync_cartesian_forward` adapts the upstream `CartesianTransformer.forward` in `metatrain/pet/modules/transformer.py`. It applies the padded cutoff mask on the device and retains the upstream transformer operations.
- The adaptive cutoff functions adapt the computations in `metatrain/pet/modules/adaptive_cutoff.py` into a fused Warp solver and preserve the position derivative.
- `_pad_features` adapts the reverse-edge and dummy-slot indexing conventions in `metatrain/pet/modules/structures.py` for padded replay. Preprocessing calls the upstream API at runtime.

## AnySolv Compact and e3nn

`desktop/chemistry/pes_net_anysolv_warp.py` adapts inference code from the MIT-licensed AnySolv 0.1.0 distribution. The package lists Anton Z. Ni as author. The adapted backbone files carry copyright for Meta Platforms, Inc. and affiliates. The AnySolv wheel's original license identifies Meta, Inc. and its affiliates. [AnySolv 0.1.0](https://pypi.org/project/anysolv/0.1.0/) · [Original wheel MIT license](NET-CORE/anysolv-0.1.0-LICENSE.txt).

- The angular functions adapt the safe Euler-angle derivatives and rotation conventions in `anysolv/_backbone/common/rotation.py` to closed-form rotations and fused CUDA operations. The upstream rotation file credits the Wigner-D implementation in e3nn 0.4.0. [e3nn source](https://github.com/e3nn/e3nn/blob/3afd6b07a19a2daa94864c50c5baeda0ff1fc6a9/e3nn/o3/_wigner.py) · [Original e3nn MIT license](NET-CORE/e3nn-0.4.0-LICENSE.txt) · [Original e3nn government-rights notice](NET-CORE/e3nn-0.4.0-NOTICE.txt).
- The fused forward pass preserves the operations and parameter layout of `escn_md.py`, `escn_md_block.py`, `nn/embedding.py` and `nn/execution_backends.py`. Ester Studio implements the altered tensor layout, GPU kernels, caching and graph replay around those operations.
- `desktop/anysolv-solvents.json` presents the named solvent descriptor values from AnySolv's packaged Minnesota SMD template table in Ester Studio's lookup format.

The AnySolv inference-code license and the e3nn attribution apply to the code adaptation above. Model assets and third-party wheels have their own distribution records. The separately obtained `model_compact.pt` comes from the AnySolv 0.1.0 wheel. The publisher distributes `model_moe.pt` separately under the FAIR Chemistry License, outside Ester Studio's component recipe. [AnySolv release and license scope](https://pypi.org/project/anysolv/0.1.0/#description).
