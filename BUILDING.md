# Build Lactone Studio (LS) / Ester Studio (ES) and replace runtimes from the exported source

> **Unofficial Modified Version Notice (`LICENSE.txt` Article 7)**: **Lactone Studio (LS)** (`v2.2.1-lactone.1`, maintained by `mcardZH` at https://github.com/mcardZH/Lactone-Studio) is an unofficial modified version based on **Ester Studio (ES) v2.2.1** (by Zixuan Zhang, https://github.com/Ahey1/Ester-Studio). For macOS native development and `.app`/`.dmg` packaging (`npm run native:stage:darwin` and `npm run package:mac`), see [README.md](README.md). The sections below preserve the upstream Windows source-snapshot build documentation.

## Current xTB/PES runtime and a locally modified library

The current runtime uses xTB 6.8.0 with separate official, GFN0 stack-header
derivative and FIRE variants. g-xTB is a user-supplied external CLI; it is not
one of the distributed variants. The source archive includes the actual PES
Python modules, provider/model code, fixed source archives, patches and build
controls under `third-party/corresponding-sources/pes/`, covered by
`third-party/pes-corresponding-source-index.json` and the central source index.
Earlier GNU 6.7/native instructions below retain their original component scope;
they are not the source identity of the newer PES libxtb provider.

For a fresh ordinary runtime, `scripts/native/assemble-xtb-v208.py` has a
dedicated `--external-gxtb` profile. It needs only the pinned official xTB ZIP,
the verified GFN0 PE stack derivative, the exact FIRE build output, its compiler
support/OpenBLAS files and licenses. It neither requires nor reads a g-xTB ZIP
or g-xTB license. Supply those ordinary input locations explicitly:

```text
python scripts/native/assemble-xtb-v208.py --external-gxtb --official-zip OFFICIAL_XTB_ZIP --stack64 VERIFIED_STACK64_EXE --fire-build FIRE_BUILD_DIRECTORY --tools PINNED_FIRE_TOOLCHAIN --math-bin PINNED_OPENBLAS_BIN --openblas-licenses OPENBLAS_LICENSE_DIRECTORY --legacy-licenses PINNED_COMPILER_LICENSE_DIRECTORY --node NODE_EXE --lock-output NEW_LOCK_JSON
```

The source and file hashes in
`third-party/build-inputs/declarations/xtb-v208-inputs.json` and
`xtb-v208-assembly.json` remain authoritative. The FIRE builder is
`scripts/native/build-xtb-v208-fire.py`; its complete modified sources, exact
tool requirements and offline build options are provided under the PES source
material directory. No scientific library method or parameter is changed by
the external-program profile. It emits the v4 descriptor with only official,
GFN0-stack64 and FIRE variants and verifies that descriptor using the desktop
runtime contract. The default profile remains the historical v3 reproduction
route and explicitly requires its legacy g-xTB inputs; it is not the current
public preparation step.

`third-party/corresponding-sources/pes/libxtb-relink/PUBLIC-RELINK.md` describes
the independent re-link recipe and its exact inputs. Re-linking is an explicit
local build operation, not part of browsing a result or exporting source.
To admit a compatible modified library, supply an options JSON containing
absolute user-chosen `sourceRoot`, `baseLibraryRoot`, `basePesRoot`,
`replacementLibrary` and fresh `outputRoot`, then run:

```text
node scripts/release/derive-pes-library.mjs derive-options.json
```

The tool verifies the complete parent library inventory and creates a new
`libxtb/` plus `source-overlay/desktop/packaging/` containing two matching
derived locks. Apply that overlay only to your independent source copy, then
build/assemble that copy and call `refreshPesProductRuntime` from
`scripts/portable/refresh-pes-product-runtime.mjs` with the derived `libxtb/`
as `residentRoot`. The staging owner checks remain active. The assembled
application, its PES runtime manifest and the component manifest must all
describe the new bytes. A DLL-only overwrite without these identity updates
is intentionally not treated as an admitted configuration.

The derivation does not execute the DLL. The runtime checks the actual loaded
API 20000, dependencies and parameters when used; compatible modifications
retain their actual new identity and do not claim official scientific approval.
Keep source/patch/build materials and all applicable LGPL notices with a
redistributed modification. No compiler is required for ordinary use of the
provided portable application.

Ester Studio is the current name of SY-Studio/SciYue. The project open and save
entry points use `.es` indexes. Historical source paths, receipt schemas and
internal compatibility identifiers retain their existing names.

Use Windows x64, Node.js 24 or newer (built-in zstd support), and an explicitly
selected Python >=3.12 as bootstrap tools. Run commands in the independent
exported source root. A source copy may be kept in Git. The tools do not install
globally, change PATH, execute a downloaded installer, or run scientific jobs.
Self-built output need not be bit identical to the maintained binary; it remains
unvalidated until separately tested.

## Offline Windows Setup and its corresponding source archive

Windows Setup builds use the existing portable-shaped assembly as a staging
input. The installer is a single Inno Setup executable, while the source ZIP is
built from the exact corresponding source snapshot. Setup asks for one folder.
It places program slots in `app/`, the persistent client bridge in
`mcp/es-mcp-bridge.exe`, and user data in `data/` under the chosen root.
The Advanced option can point to an external shared data folder. The separate
import page reads a signed public 2.2.1 portable root or a signed installed
root with a supported version up to the current program. Use a distinct
destination for an independent import. Existing installations using `apps/` retain their slot directory in place.

Build the top-level launcher with the materialized Zig toolchain:

```text
node scripts/release/build-installed-launcher.mjs --version 2.2.2 --toolchain ABS_TOOLCHAIN_DIRECTORY --output ABS_NEW_LAUNCHER_DIRECTORY
```

Supply `assemble-setup.py` with an exact manifest-bearing candidate, the
compiled launcher and a fresh output directory. Pass the `es-worker-job.exe`,
`es-mcp-dpapi.node`, standalone `es-mcp-bridge.exe` and its corresponding Node.js
license as `--worker`, `--dpapi-addon`, `--bridge` and `--bridge-license`. Pass the frozen source export
directory as `--source`. The tool hashes each payload member and verifies the
source archive against the source export manifest. `--all-layers --published-at`
also produces the complete layer archives and unsigned feed manifest for signing.

The Windows process-identity helper is an AnyCPU (MSIL) app-core DLL that
loads in both x64 and native ARM64 Windows PowerShell.
The source archive includes the reviewed binary and its corresponding
`desktop/task-system/platform/windows-process-identity.cs`. Normal application
queries load that assembly. The packaged application does not compile it.

To rebuild a local development copy, run the Windows Framework x64 C#
compiler from the project root. The Framework compiler may produce different
module IDs on a repeat build. Release staging requires the reviewed binary
and corresponding source hashes in `assemble-setup.py`.

```powershell
$csc = Join-Path $env:SystemRoot 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
& $csc /nologo /target:library /optimize+ /platform:anycpu /out:windows-process-identity.dll desktop\task-system\platform\windows-process-identity.cs
```

For the final installer, supply the explicit Inno compiler path as `--iscc`,
and provide the signed channel envelope as `--signatures`. The assembler verifies
the envelope against the selected channel trust key and against the staged files
before compiling. Its output is `Ester-Studio-v2.2.2-Setup.exe` and
`Ester-Studio-v2.2.2-source-code.zip` (the Beta installer has `-Beta-Setup.exe`
in its name). Engineering builds with `--test` require an explicit `/DIR` and
`/ES_TEST=1`, skip desktop shortcuts, and use the same local program layout.
The optional `/ES_SHARED_DATA` argument overrides the default `data/` directory.

For a Dev machine version such as `2.2.2-dev2`, select the Beta channel
and an empty revision. The resulting installer is named after that version.
A public 2.2.1 portable user starts with Setup. Installed users may also import
from a different supported installation. Import follows the source installation's
actual data location and leaves its program and data in place.
In installed Dev builds the chosen shared data root can contain
`dev-update-source.json`, for example
`{"schemaVersion":1,"source":"http://192.168.1.20:8765/update.json"}`.
Use the actual host serving the signed Dev manifest and its named layer archives.
The same setting accepts HTTPS, an absolute local path or a Windows share.
The Stable installation checks official GitHub releases. A Dev installation checks
its configured Dev source and official releases and selects the highest eligible
version. Each source authenticates with its own keys. The installed root keeps
its original channel and data location when a Dev installation adopts Stable code.
Checking a new installation reads release metadata. Downloading the signed
program layers requires the user's action until automatic downloads are enabled.
Keep both channel-specific public keys when packaging and keep private signing
keys outside all product and source artifacts.

## 1. Frontend and locked Electron bootstrap

```text
npm ci
npm run prepare:desktop
npm run build
```

Use the exact package-lock.json with development dependencies. prepare:desktop
explicitly acquires the locked Electron runtime when absent; build prepares the
source-controlled runtime assets and runs TypeScript/Vite. Exporting source does
not execute any of these commands.

## 2. Materialize the unchanged native and toolchain inputs

Inspect third-party/build-inputs/acquisition.json and its README. The exact
archive URLs, sizes/SHA256, member mappings, original native-runtime inventory
and toolchain inventory remain their fixed parent contracts. Do not substitute
an arbitrary pip/Conda environment or an installed compiler.

The GNU rebuild route explicitly skips the historical Intel xTB payload:

```text
python scripts/release/materialize.py plan --skip-xtb --cache=C:/owned/exact-archives
python scripts/release/materialize.py fetch --skip-xtb --cache=C:/owned/exact-archives
python scripts/release/materialize.py materialize --skip-xtb --cache=C:/owned/exact-archives
```

An offline cache with the exact declared archives is equally valid. Skipping
xTB removes only that payload and archives used exclusively by it; shared
archives and every selected native/toolchain member retain their original byte
identities. Existing or partial payload roots are protected, so use a fresh
source copy rather than merging them.

If an acquisition manifest still contains the historical xTB payload, omitting
both selection flags fails. --legacy-xtb explicitly selects that historical
contract for reproducing an old build; it is not a fallback for the new GNU
route. The original historical declarations/archives are not rewritten by this
selection. No old 15-member count, Intel support DLL list or old PE-header patch
is applied to a new GNU output.

## 3. Build the GNU xTB runtime from its actual corresponding sources

The two exact source-side entries are:

- [GNU-RUNTIME-REBUILD.md](third-party/corresponding-sources/GNU-RUNTIME-REBUILD.md): GNU runtime/support libraries and R0 support.
- [XTB-GNU-REBUILD.md](third-party/corresponding-sources/XTB-GNU-REBUILD.md): scientific source/pins, xTB executable, parameters and complete runtime integration.

Both files must actually exist and their exact path/bytes/SHA256 must be covered
by third-party/corresponding-source-index.json. The index must likewise cover
the referenced source archives and recipe files; a matching filename alone is
not sufficient. If any required indexed material is missing, stop. materialize
does not select another xTB binary or make build closure true by metadata.

The runtime guide's parameterized entry uses these exact public paths. Choose
your own bootstrap archive directory and a fresh ASCII source/build path:

```powershell
$SourceRoot = (Resolve-Path '.').Path
$Python = Read-Host 'Absolute bootstrap Python 3.12+ executable'
$BootstrapDir = Read-Host 'Directory of exact bootstrap archives named in the GNU guide'
$Sources = Join-Path $SourceRoot 'third-party/corresponding-sources'
$GNURecipe = Join-Path $Sources 'build-support/gnu-runtime/rebuild-gnu-runtime.py'
$GNUIndex = Join-Path $Sources 'GNU-RUNTIME-SOURCE-INDEX.json'
$GNUWork = Join-Path $SourceRoot 'build/gnu-runtime-a01'
& $Python -s -B $GNURecipe plan --index $GNUIndex --archive-dir $BootstrapDir --work-root $GNUWork
& $Python -s -B $GNURecipe prepare --index $GNUIndex --archive-dir $BootstrapDir --work-root $GNUWork
& $Python -s -B $GNURecipe build --index $GNUIndex --work-root $GNUWork --jobs 4 --memory-gib 8 --max-seconds 5400
```

These are explicit user commands, not commands executed during source export.
The runtime recipe's runtime-out/bin and sy-gnu-runtime-user-rebuild-v1 receipt
are not a product v2 runtime by themselves. Continue with XTB-GNU-REBUILD.md to
build/relink the scientific executable, preserve its parameters and integrate
the complete runtime and actual product source receipt. The public recipe is
not called verified merely because its files have been supplied.

### 3a. The 2.0.3 H-only initialization modification

The preceding GNU guides retain the original parent-build route. This release
also supplies the actual ES modification at
[es-initial-velocity](third-party/corresponding-sources/build-support/xtb-gnu/es-initial-velocity/README.md).
Its exact patch and unchanged upstream archive reproduce the actual modified
`src/dynamic.f90`. The scientific version remains 6.7.0; the published composite
build ID is `5071a886-gnu132-r2-es-hcap-openblas033-v1`. The modification is under
the upstream LGPL-3.0-or-later terms, separate from the application license.

The four `scripts/native/` files are supplied together at their original paths.
`rebuild-xtb-initial-velocity.py` uses the pinned source archives and a caller's
existing GCC 13.2/meson 1.4.1 tools. It does not install a compiler or choose a
private developer directory. Supply an explicit fresh work directory, the
toolchain root containing `mingw64/` and `meson-1.4.1/`, and the complete matched
2.0.2 runtime root containing `bin/` and `provenance/r2-source-receipt.json`.
The original published 2.0.2 runtime is a public parent dependency, not an
internal test package. Select your resource/time limits explicitly:

```powershell
$EsWork = Read-Host 'Fresh absolute H-initialization build directory'
$EsTools = Read-Host 'Absolute pinned GCC13.2 and meson1.4.1 tools directory'
$EsParentRuntime = Read-Host 'Absolute matched 2.0.2 runtime/resources/xtb directory'
$EsJobs = Read-Host 'Build jobs'
$EsMemoryGiB = Read-Host 'Build memory limit in GiB'
$EsMaxSeconds = Read-Host 'Build command time limit in seconds'
$EsArgs = @('--work-root', $EsWork, '--tools-root', $EsTools,
  '--runtime-root', $EsParentRuntime, '--jobs', $EsJobs,
  '--memory-gib', $EsMemoryGiB, '--max-seconds', $EsMaxSeconds,
  '--build-name', '5071a886-gnu132-r2-es-hcap-v1')
& $Python scripts/native/rebuild-xtb-initial-velocity.py @EsArgs
```

This produces a **raw executable build**, its preferred source tree and actual
build receipts. It does not by itself create or activate a complete portable
runtime. The published composition selects only the newly built executable;
all DLLs and parameters retain the exact published 2.0.2 OpenBLAS 0.3.33
identities. The raw build's OpenBLAS import-library baseline is recorded
separately and must not be mistaken for the final distributed DLL. Do not use
the old generic GNU normalization example below as though it automatically
creates this ES composition: it expects a different GNU user-build receipt.

`source-linkage.json` and its unchanged `provenance/es-initial-velocity-build.json`
bind the actual published executable, source patch and parent composition.
These are evidence for the published bytes, not a receipt for a new user's
binary. A new build needs its own source/build and full runtime inventory;
The parameterized user composition helper validates the actual raw build and
the exact public parent before copying its DLLs, licenses and parameters:

```powershell
$EsUserRuntime = Join-Path $SourceRoot '.local/user-xtb-runtime'
$EsCompose = @('--source-root', $SourceRoot, '--build-root', $EsWork,
  '--parent-runtime', $EsParentRuntime, '--output', $EsUserRuntime)
& $Python scripts/native/compose-xtb-initial-velocity.py @EsCompose
# After reviewing that plan, explicitly create the new user runtime.
& $Python scripts/native/compose-xtb-initial-velocity.py @EsCompose --apply
```

This helper prints a new user build/engine identity; it does not register,
activate or execute that runtime, and it does not call it the official build.
Its runtime output must be inside the customer's extracted source copy for
the following direct admission step. The original build directory may be
outside that source copy:

```powershell
$EsMembers = $EsUserRuntime + '-members.json'
$EsReceipt = Join-Path $EsUserRuntime 'provenance/user-initial-velocity-composition.json'
$EsAdmission = @('--source-root', $SourceRoot, '--runtime', $EsUserRuntime,
  '--members', $EsMembers, '--source-receipt', $EsReceipt,
  '--default-pins', (Join-Path $SourceRoot 'third-party/build-inputs/gnu-xtb/default-scientific-pins.json'),
  '--id', 'user-hcap', '--local-modified')
& $Python scripts/release/admit-built-xtb.py @EsAdmission
# After reviewing the plan, write the new source-copy runtime and lock.
& $Python scripts/release/admit-built-xtb.py @EsAdmission --apply
```

This direct-v2 route explicitly understands the user-composition receipt.
The optional `--activate` also changes only that customer's source-copy lock;
it does not update an official release or any other installation.
The stock application admits specific scientific engine identities. To use a
self-built identity for MD/MTD, the customer's source copy must explicitly add
the verified returned identity to `MD_ENGINE_IDENTITIES` in
`desktop/chemistry/conformer_native_md.py` and rebuild its chemistry host.
Any runtime-lock registration must refer to that actual new descriptor,
inventory and user-composition receipt. Do not relabel that receipt as the
official `es-xtb-initial-velocity-source-build/v1`, copy the official identity,
or send the user-composition schema through the old raw-build normalizer.
`admit-built-xtb.py --es-initial-velocity` is the separate verifier for its
explicit official build-receipt contract and never silently accepts arbitrary
new scientific identities.
Source provision does not require a customer to recreate a byte-identical
official package, or claim a clean-room/scientific validation they have not run.

## 4. Normalize, admit and explicitly activate the raw user build

The scientific recipe emits output/xtb-build-receipt.json with schema
sy-xtb-gnu-user-source-build-v1, bin/, share/xtb/, preferred-source-tree.json and
the actual GNU receipt. This is raw source-build output, not a product v2 tree.
Use the explicit bridge below; do not rename its schema or invent an R2 receipt.

```powershell
$XtbWork = Join-Path $SourceRoot 'build/xtb-gnu-a01'
$DefaultPins = Join-Path $SourceRoot 'third-party/build-inputs/gnu-xtb/default-scientific-pins.json'
$RawOutput = Join-Path $XtbWork 'output'
$PreferredSource = Join-Path $XtbWork 'source'
$GNURuntimeOutput = Join-Path $GNUWork 'runtime-out'
$AdmissionArgs = @('--source-root', $SourceRoot, '--raw-output', $RawOutput, '--preferred-source-root', $PreferredSource, '--gnu-runtime-output', $GNURuntimeOutput, '--default-pins', $DefaultPins, '--id', 'gnu-local-01', '--local-modified')
& $Python scripts/release/admit-built-xtb.py @AdmissionArgs
# Review the plan before explicitly writing and activating a new source-copy lock.
$Admitted = & $Python scripts/release/admit-built-xtb.py @AdmissionArgs --apply --activate | ConvertFrom-Json
$XtbRoot = Join-Path $SourceRoot (Join-Path $Admitted.root 'xtb')
```

This bridge checks the source-export snapshot's exact XTB/GNU indexes and
licenses, all selected scientific pins, actual preferred scientific sources
against their build-time tree, GNU input tree/digest and explicit build origin,
every bin/share member, six actual GNU DLLs, fixed LP64 BLAS/VC bytes and all
parameter files. Source/parameter changes are recorded explicitly. The guides
and indexes must exist and match their exported identities. No xTB, compiler,
installer or scientific program runs during admission.

Plan writes nothing. --apply creates a fresh .local/xtb-normalized/ID with indexed
licenses/proofs, a sy-xtb-normalized-user-build/v1 composite source receipt,
inventory.json, runtime.json and an external full member manifest. It then uses
the actual desktop/xtb-runtime-contract.cjs to create a fresh
.local/dependencies/win-x64/xtb-local-modified-ID lock/inventory, retaining the
previous declaration. --activate requires --apply and atomically switches only
this source-copy xTB lock. Native/toolchain locks and source inputs are unchanged.
Existing IDs or partial outputs are protected.

All user builds use explicit --local-modified and independent engine identities.
localUseReady means structural local admission only. officialBinaryIdentity,
numericallyValidated, productReady and public approval remain false. A receipt
does not establish numerical acceptance.

The earlier direct-v2 API remains with --runtime, --members and --source-receipt
for a completed v2 tree and its actual R2 source-build receipt. Its strict full
membership and source/pins checks remain. It is not needed for the public raw
recipe route. No fixed Intel DLL list/15-member count applies to GNU output.
Generated binaries stay in local output roots, not corresponding-source trees.

## 5. Fresh preparation and native engine build

The shared solvent table is `src/data/conformer-solvation.json`. Keep this one
source file: its 298 K display values and native method-specific reference
values have different meanings. The frontend and
`desktop/chemistry/conformer_solvation.py` consume that same table; the native
engine spec bundles it as `conformer-solvation.json` in its extraction root.
Do not create a second numeric table or substitute display values for the
native parameters. The public source manifest binds the canonical file once,
and `source-native-identity.json` also records it as the seventh engine build
input, alongside the six existing builder/control files. The profile lists it
under `nativeDataSources`, separately from Python `nativeSources`.

Read the exact Python executable from desktop/packaging/native-toolchain.lock.json
and invoke it with -I -B, rather than a global Python/Conda executable:

```powershell
$Toolchain = Get-Content -LiteralPath './desktop/packaging/native-toolchain.lock.json' -Encoding UTF8 -Raw | ConvertFrom-Json
$NativePython = Join-Path $SourceRoot (Join-Path $Toolchain.root $Toolchain.python)
$Prepared = & $NativePython -I -B scripts/native/prepare.py prepare --run-id fresh-01 | ConvertFrom-Json
$LocalBuild = & $NativePython -I -B scripts/release/build-native-local.py --run-id fresh-01 --preparation $Prepared.preparation.path | ConvertFrom-Json
$NativeReceiptPath = $LocalBuild.receipt
$NativeReceipt = Get-Content -LiteralPath $NativeReceiptPath -Encoding UTF8 -Raw | ConvertFrom-Json
$NativeRoot = Join-Path $SourceRoot $NativeReceipt.output
```

Preparation verifies the complete current members, paths and links and runs
fresh current-root import/DLL/compiler probes. Native source identity includes
all six builder inputs, including runtime_pruning.py and the exact output recipe.
The local builder retains source/build-contract, pruning, unresolved-import and
output-member checks. It records the actual sourceContract, not a source-only
hash or old acceptance receipt. Logs remain in its fresh .cache build directory;
the bounded local compilation owns stopping its subprocess tree. A successful
local build is not a scientific or public-release acceptance.

For an ASE preferred-Python-source overlay, use the separately supplied
third-party/corresponding-sources/LOCAL-LIBRARY-REBUILD.md and the explicit
scripts/release/derive-local-lgpl-runtime.py plan/apply interface. Do not disable
parent lock or complete DLL inventory verification to accept an overlay.

For the explicit same-ABI native LGPL shared-library route, use
third-party/corresponding-sources/LOCAL-LIBRARY-REPLACEMENT.md and
scripts/release/replace-native-libraries.py. It creates a fresh complete native
copy from an actual parent build receipt, declared source/build evidence and
strict component delta. It does not require a complete native refreeze and does
not change the official 155-DLL recipe. Its distinct replacement receipt is
accepted by the assembler; actual downstream loading remains a separate test.
The replacement helper alone has the adjacent narrow MIT license.
The guide documents the exact baseline-bound libiconv/charset ancillary-export
profile. Such receipts explicitly limit compatibility to the current host and
do not claim full parent-export equivalence or actual loading.

## 6. Custom GNU FFmpeg and final portable assembly

Use [FFMPEG-GNU-REBUILD.md](third-party/corresponding-sources/FFMPEG-GNU-REBUILD.md).
It must actually exist and be covered by its exact path/bytes/SHA256 in
third-party/corresponding-source-index.json, together with its supplemental
source/build materials. Rebuild
its matching codec profile, then apply the documented replacement to a fresh
complete copy of the locked Electron tree; retain the original Electron tree
and the applicable licenses/notices. Merely keeping the stock FFmpeg DLL is not
the custom rebuild/replacement step. Missing indexed build inputs are a blocker,
not permission to select a different upstream binary.

Build the launcher with the locked compiler and checked-in icon, then explicitly
supply the complete native engine, admitted xTB runtime and custom Electron root:

```powershell
$ElectronCustom = Read-Host 'Complete locked Electron copy after FFMPEG-GNU-REBUILD replacement'
$OutputRoot = Read-Host 'Fresh separate output directory'
$Launcher = node scripts/release/build-launcher-local.mjs --run=fresh-launcher-01 | ConvertFrom-Json
$LauncherPath = Join-Path $SourceRoot $Launcher.data.artifact.path
$DistPath = Join-Path $SourceRoot 'dist'
node scripts/release/assemble-local.mjs "--dist=$DistPath" "--native=$NativeRoot" "--native-receipt=$NativeReceiptPath" "--native-receipt-root=$SourceRoot" "--xtb=$XtbRoot" "--launcher=$LauncherPath" "--out=$OutputRoot" "--electron=$ElectronCustom"
```

GNU v2 requires an actual native candidate or local-self-build receipt. The
assembler checks every native member and source/builder identity against the
exported source, reads the receipt's real buildContract/sourceContract, and
writes native origin plus the actual xTB runtimeManifest anchor into the original
manifested dependencies.json. It does not search for old receipts or substitute
source-only metadata. Legacy receipt-optional assembly remains its unverified
historical API, not the GNU v2 route.

Output must be fresh and outside every input/source root. Keep complete native
and xTB licenses/share/parameter files; root LICENSE.txt and third-party licenses
are retained. No developer profile, Multiwfn path, resource confirmation or old
scientific receipt is injected. The self-assembled directory remains explicitly
unvalidated and publicDistributionApproved=false. Actual source rebuild,
modified-library replacement, scientific tests, unfamiliar Windows/CPU checks
and any publication decision require their own evidence; no upload occurs here.
