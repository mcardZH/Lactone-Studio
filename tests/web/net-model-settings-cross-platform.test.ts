import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { NetModelSnapshot, NetModelStatus } from '../../src/modeling/pes/net-model-settings';
import { createAuxiliaryTools } from '../../src/web/mcp/auxiliary-tools';
import NetInstallAction from '../../src/web/modeling/NetInstallAction';
import { NetModelPickerView } from '../../src/web/modeling/NetModelPicker';
import NetModelSettings from '../../src/web/modeling/NetModelSettings';
import { SETTINGS_PAGES } from '../../src/web/modeling/SettingsPanel';
import GxtbPathControl from '../../src/web/results/GxtbPathControl';

const repoRoot = path.resolve(__dirname, '../..');

const sampleModels: NetModelStatus[] = [
  {
    assetId: 'aimnet2',
    label: 'AIMNet2 通用',
    distribution: 'bundled',
    fileName: 'aimnet2_wb97m_d3_0.pt',
    version: 'aimnet2-wb97m-d3_0',
    publisher: 'Isayev Lab',
    license: 'MIT',
    sha256: 'f0f7c054539ad3261bd36f9b11c56d12f87cb723e25bea7521755bbd3ec24e28',
    bytes: 8836941,
    backend: 'aimnet',
    runtimeVersion: '0.2.6',
    methods: [{ id: 'aimnet2-auto', scope: 'molecule', label: 'AIMNet2-auto' }],
    status: 'missing',
    runtimeAvailable: true,
    runtimeDevices: { cpu: true, gpu: true },
  },
  {
    assetId: 'mace-polar-1-m',
    label: 'MACE-POLAR-1-M',
    distribution: 'user',
    fileName: 'MACE-POLAR-1-M.model',
    version: 'mace_polar_1',
    publisher: 'ACEsuit',
    license: 'ASL',
    sha256: 'fab8b8713c832f31a2a853aaa22fd638be8a369cbf5095e6b3e982a18d10e93a',
    bytes: 68133235,
    backend: 'mace-torch',
    runtimeVersion: '0.3.17',
    methods: [{ id: 'mace-polar-1-m', scope: 'periodic', label: 'MACE-POLAR-1-M' }],
    status: 'missing',
    runtimeAvailable: false,
    runtimeDevices: { cpu: false, gpu: false },
  },
];

const localPythonSnapshot: NetModelSnapshot = {
  version: 'a'.repeat(64),
  models: sampleModels,
  environmentMode: 'local-python',
  platform: 'darwin-arm64',
  pythonPath: '/opt/homebrew/Caskroom/miniforge/base/envs/lactone-net/bin/python3',
  torchVersion: '2.6.0',
  gpuBackend: 'mps',
};

const managedSnapshot: NetModelSnapshot = {
  version: 'b'.repeat(64),
  models: sampleModels,
  environmentMode: 'managed',
  platform: 'win32-x64',
  pythonPath: 'D:\\Lactone\\pes\\python\\python.exe',
  torchVersion: '2.6.0',
  gpuBackend: 'cuda',
};

function createFakeWindow(bridge: Record<string, unknown>) {
  return {
    sciyueDesktop: bridge,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    navigator: { clipboard: { writeText: async () => {} } },
    localStorage: { getItem: () => null, setItem: () => {} },
  } as unknown as Window;
}

describe('Cross-platform MLIP Settings, Disabled Auto-Updater, and Category C GxtbPathControl', () => {
  it('NetModelSettings in local-python mode renders Conda/SCIYUE_PYTHON guidance, enables local import for bundled & user assets, and omits managed-only cards', () => {
    const fakeWindow = createFakeWindow({
      readNetModels: async () => localPythonSnapshot,
      importNetModel: async () => localPythonSnapshot,
      openNetModelLink: async () => {},
      netInstall: async () => ({ phase: 'unavailable', environment: { ready: false, unsupportedManagedInstall: true } }),
    });

    const html = renderToStaticMarkup(
      createElement(NetModelSettings, {
        ownerWindow: fakeWindow,
        active: true,
        initialSnapshot: localPythonSnapshot,
      }),
    );

    expect(html).toContain('本地 / Conda Python 运行环境');
    expect(html).toContain('SCIYUE_PYTHON');
    expect(html).toContain('SCIYUE_NET_PYTHON');
    expect(html).toContain('Apple Silicon MPS');
    expect(html).toContain('Torch 2.6.0');
    expect(html).toContain(localPythonSnapshot.pythonPath!);
    expect(html).toContain('导入 AIMNet2 通用');
    expect(html).toContain('导入 MACE-POLAR-1-M');
    expect(html).not.toContain('AnySolv Compact（神经溶剂层）');
    expect(html).not.toContain('临时下载');
    expect(html).not.toContain('共用运行环境');
    expect(html).not.toContain('装环境');
  });

  it('NetModelSettings in managed mode preserves SharedNetEnvironment, AnySolvInstallation, and NetTemporaryDownloads', () => {
    const fakeWindow = createFakeWindow({
      readNetModels: async () => managedSnapshot,
      importNetModel: async () => managedSnapshot,
      openNetModelLink: async () => {},
      netInstall: async () => ({ phase: 'idle' }),
      subscribeNetInstall: () => () => {},
    });

    const html = renderToStaticMarkup(
      createElement(NetModelSettings, {
        ownerWindow: fakeWindow,
        active: true,
        initialSnapshot: managedSnapshot,
      }),
    );

    expect(html).toContain('共用运行环境');
    expect(html).toContain('AnySolv Compact（神经溶剂层）');
    expect(html).toContain('临时下载');
    expect(html).not.toContain('本地 / Conda Python 运行环境');
  });

  it('NetInstallAction returns empty markup in local-python mode', () => {
    const fakeWindow = createFakeWindow({
      netInstall: async () => ({ phase: 'unavailable', environment: { ready: false, unsupportedManagedInstall: true } }),
    });
    const html = renderToStaticMarkup(
      createElement(NetInstallAction, {
        model: sampleModels[0],
        installation: {
          install: fakeWindow.sciyueDesktop?.netInstall,
          state: undefined,
          jobs: [],
          revision: 0,
          pendingKeys: [],
          keyFor: (a, d, p) => `${a}:${d}:${p}`,
          busy: false,
          start: async () => {},
          cancel: async () => {},
          cancelError: '',
          ownerWindow: fakeWindow,
        },
        environmentMode: 'local-python',
      }),
    );
    expect(html).toBe('');
  });

  it('NetModelPickerView renders local import and hides managed buttons in local-python mode, contrasting with managed mode', () => {
    const localWindow = createFakeWindow({
      readNetModels: async () => localPythonSnapshot,
      netInstall: async () => ({ phase: 'unavailable', environment: { ready: false, unsupportedManagedInstall: true } }),
    });
    const localHtml = renderToStaticMarkup(
      createElement(NetModelPickerView, {
        domain: 'molecule',
        method: 'aimnet2-auto',
        allowed: ['aimnet2-auto'],
        ownerWindow: localWindow,
        initialSnapshot: localPythonSnapshot,
        onApply: () => {},
        onCancel: () => {},
      }),
    );
    expect(localHtml).toContain('选择神经网络势能');
    expect(localHtml).toContain('aria-label="导入 AIMNet2-auto 权重"');
    expect(localHtml).not.toContain('装环境');
    expect(localHtml).not.toContain('下载 AIMNet2-auto 权重');

    const managedWindow = createFakeWindow({
      readNetModels: async () => managedSnapshot,
      netInstall: async () => ({ phase: 'idle' }),
      subscribeNetInstall: () => () => {},
    });
    const managedHtml = renderToStaticMarkup(
      createElement(NetModelPickerView, {
        domain: 'molecule',
        method: 'aimnet2-auto',
        allowed: ['aimnet2-auto'],
        ownerWindow: managedWindow,
        initialSnapshot: managedSnapshot,
        onApply: () => {},
        onCancel: () => {},
      }),
    );
    expect(managedHtml).toContain('aria-label="下载 AIMNet2-auto 权重"');
    expect(managedHtml).not.toContain('aria-label="导入 AIMNet2-auto 权重"');

    // When a bundled model has its weight ready on managed Windows but GPU runtime is not yet enabled, "装环境" appears
    const partialManagedSnapshot: NetModelSnapshot = {
      ...managedSnapshot,
      models: managedSnapshot.models.map(m =>
        m.assetId === 'aimnet2'
          ? { ...m, status: 'bundled', runtimeAvailable: false, runtimeDevices: { cpu: false, gpu: false } }
          : m,
      ),
    };
    const partialManagedHtml = renderToStaticMarkup(
      createElement(NetModelPickerView, {
        domain: 'molecule',
        method: 'aimnet2-auto',
        allowed: ['aimnet2-auto'],
        ownerWindow: managedWindow,
        initialSnapshot: partialManagedSnapshot,
        onApply: () => {},
        onCancel: () => {},
      }),
    );
    expect(partialManagedHtml).toContain('装环境');
  });

  it('NetModelSettings does not render NetDeviceControl (安装目标) while initial snapshot is loading', () => {
    const fakeWindow = createFakeWindow({
      readNetModels: () => new Promise(() => {}),
      netInstall: async () => ({ phase: 'idle' }),
      subscribeNetInstall: () => () => {},
    });
    const loadingHtml = renderToStaticMarkup(
      createElement(NetModelSettings, {
        ownerWindow: fakeWindow,
        active: true,
      }),
    );
    expect(loadingHtml).toContain('正在读取权重状态…');
    expect(loadingHtml).not.toContain('安装目标');
  });

  it('auxiliary-tools settings_show schema and description omit update page and reject update requests', () => {
    const tools = createAuxiliaryTools({
      workbench: {
        layout: { paneSizes: { leftWidth: 26, rightWidth: 320 }, folds: {} },
        updateLayout: () => {},
        restoreBuiltin: () => {},
      } as unknown as Parameters<typeof createAuxiliaryTools>[0]['workbench'],
      captureCitations: async () => ({ facts: [], warnings: [], retainedDocumentIds: [], decisions: {} }),
    });
    const settingsShow = tools.find(tool => tool.name === 'settings_show');
    expect(settingsShow).toBeDefined();
    const pageProp = (settingsShow!.inputSchema as { properties: { page: { enum: readonly string[] } } }).properties.page;
    expect(pageProp.enum).not.toContain('update');
    expect(settingsShow!.description).not.toContain('update');
    expect(() => settingsShow!.call({ page: 'update' })).toThrow(/无效的 page/);
  });

  it('SettingsPanel and WorkspaceShell omit the portable auto-updater tab, component, and startup hook', () => {
    expect(SETTINGS_PAGES.some(([id]) => (id as string) === 'update')).toBe(false);

    const settingsSource = fs.readFileSync(path.join(repoRoot, 'src/web/modeling/SettingsPanel.tsx'), 'utf8');
    expect(settingsSource).not.toContain('PortableUpdateSettings');
    expect(settingsSource).not.toContain("id === 'update'");

    const shellSource = fs.readFileSync(path.join(repoRoot, 'src/web/modeling/WorkspaceShell.tsx'), 'utf8');
    expect(shellSource).not.toContain('usePortableUpdate');
    expect(shellSource).not.toContain('PortableUpdateProgress');
    expect(shellSource).not.toContain('PortableUpdateSettings');
  });

  it('GxtbPathControl renders platform-specific gxtbInstallHint inside OpusInfoBadge', () => {
    try {
      vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: 'Macintosh' });
      const macHtml = renderToStaticMarkup(createElement(GxtbPathControl));
      expect(macHtml).toContain('g-xTB 解压与安装说明');
      expect(macHtml).toContain('lib/*.dylib');

      vi.stubGlobal('navigator', { platform: 'Linux x86_64', userAgent: 'Linux' });
      const linuxHtml = renderToStaticMarkup(createElement(GxtbPathControl));
      expect(linuxHtml).toContain('g-xTB 解压与安装说明');
      expect(linuxHtml).toContain('lib/*.so');

      vi.stubGlobal('navigator', { platform: 'Win32', userAgent: 'Windows NT 10.0' });
      const winHtml = renderToStaticMarkup(createElement(GxtbPathControl));
      expect(winHtml).toContain('g-xTB 解压与安装说明');
      expect(winHtml).toContain('保留同包 DLL');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
