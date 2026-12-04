import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Flame, Sparkles } from 'lucide-react';
import { useOpusComputeBusy } from '../opus-review-edition';

export interface SimulationDockCardProps {
  optContent: ReactNode;
  mdContent: ReactNode;
  optRunning?: boolean;
  mdRunning?: boolean;
}

/** Unified OPT / MD segmented deck with smooth left/right sliding toggle.
 * Keeps both panes mounted so drafts, validation, and active runs are never lost. */
export default function SimulationDockCard({
  optContent,
  mdContent,
  optRunning = false,
  mdRunning = false,
}: SimulationDockCardProps) {
  const [activeTab, setActiveTab] = useState<'opt' | 'md'>('opt');
  const prevRunning = useRef({ opt: false, md: false });

  // Automatically focus whichever simulation starts running
  useEffect(() => {
    if (optRunning && !prevRunning.current.opt) setActiveTab('opt');
    else if (mdRunning && !prevRunning.current.md) setActiveTab('md');
    prevRunning.current = { opt: optRunning, md: mdRunning };
  }, [optRunning, mdRunning]);

  const anyRunning = optRunning || mdRunning;
  useOpusComputeBusy(anyRunning);

  return (
    <div
      className="opus-sim-dock"
      data-testid="opus-simulation-dock"
      data-active-sim={activeTab}
      data-running={anyRunning ? 'true' : undefined}
    >
      <div className="opus-sim-dock-hd">
        <div
          className="opus-sim-tabs"
          role="tablist"
          aria-label="预优化与分子动力学切换"
          data-active={activeTab}
          onKeyDown={(event) => {
            if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
              event.preventDefault();
              event.stopPropagation();
              setActiveTab((prev) => (prev === 'opt' ? 'md' : 'opt'));
            }
          }}
        >
          <span className="opus-sim-thumb" aria-hidden="true" />
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'opt'}
            className="opus-sim-tab"
            data-testid="opus-sim-tab-opt"
            title="预优化（快捷键 Space）"
            onClick={() => setActiveTab('opt')}
          >
            <Sparkles size={12} aria-hidden="true" />
            <span>预优化</span>
            <kbd className="opus-sim-kbd opus-sim-kbd-wide">Space</kbd>
            {optRunning && <span className="opus-sim-live-dot" aria-label="预优化运行中" />}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'md'}
            className="opus-sim-tab"
            data-testid="opus-sim-tab-md"
            title="分子动力学（MD）"
            onClick={() => setActiveTab('md')}
          >
            <Flame size={12} aria-hidden="true" />
            <span>动力学 MD</span>
            {mdRunning && <span className="opus-sim-live-dot" aria-label="MD 运行中" />}
          </button>
        </div>
      </div>

      <div className="opus-sim-pane" role="tabpanel" hidden={activeTab !== 'opt'}>
        {optContent}
      </div>
      <div className="opus-sim-pane" role="tabpanel" hidden={activeTab !== 'md'}>
        {mdContent}
      </div>
    </div>
  );
}
