import { useRef, useState } from 'react';
import { SliderNumberInput } from './SliderNumberInput';
import {
  OPUS_BORDER_WIDTH_DEFAULT,
  OPUS_BORDER_WIDTH_MAX,
  OPUS_BORDER_WIDTH_MIN,
  OPUS_BORDER_WIDTH_STEP,
  OPUS_MOTION_INTENSITIES,
  OPUS_MOTION_PACKS,
  setOpusBorderWidth,
  setOpusMotionIntensity,
  setOpusMotionPack,
  useOpusBorderWidth,
  useOpusMotionIntensity,
  useOpusMotionPack,
} from './opus-review-edition';
import {
  OPUS_FONT_PRESETS,
  setOpusFontPreset,
  useOpusFontPreset,
} from './opus-font-presets';

export default function InterfaceMotionControl() {
  const motion = useOpusMotionPack();
  const intensity = useOpusMotionIntensity();
  const borderWidth = useOpusBorderWidth();
  const fontPreset = useOpusFontPreset();
  const packRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const intRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [demoTool, setDemoTool] = useState<'measure' | 'select' | 'freeze'>('measure');
  const [relayActiveIdx, setRelayActiveIdx] = useState<0 | 1 | 2>(1);

  const isOff = motion === 'off';
  const currentFont = OPUS_FONT_PRESETS.find((item) => item.id === fontPreset) ?? OPUS_FONT_PRESETS[0];

  return (
    <div className="settings-interface-motion" data-testid="settings-interface-motion">
      <section className="sy-settings-card settings-interface settings-interface-card" aria-label="动效与算态预览">
        <div className="settings-interface-theme">
          <h3>界面动效</h3>
          <div className="settings-theme-choices" role="radiogroup" aria-label="界面动效">
            {OPUS_MOTION_PACKS.map((pack, index) => {
              const label = pack.id === 'orbit' ? `${pack.short}（默认）` : pack.short;
              const checked = motion === pack.id;
              return (
                <button
                  type="button"
                  key={pack.id}
                  ref={(node) => {
                    packRefs.current[index] = node;
                  }}
                  role="radio"
                  aria-label={label}
                  aria-checked={checked}
                  title={pack.tag}
                  tabIndex={checked ? 0 : -1}
                  className="settings-theme-choice"
                  data-settings-motion={pack.id}
                  onClick={() => setOpusMotionPack(pack.id)}
                  onKeyDown={(event) => {
                    const next =
                      event.key === 'ArrowRight' || event.key === 'ArrowDown'
                        ? (index + 1) % OPUS_MOTION_PACKS.length
                        : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
                          ? (index + OPUS_MOTION_PACKS.length - 1) % OPUS_MOTION_PACKS.length
                          : event.key === 'Home'
                            ? 0
                            : event.key === 'End'
                              ? OPUS_MOTION_PACKS.length - 1
                              : null;
                    if (next === null) return;
                    event.preventDefault();
                    setOpusMotionPack(OPUS_MOTION_PACKS[next].id);
                    packRefs.current[next]?.focus();
                  }}
                >
                  <span className="settings-theme-label">{label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="settings-interface-theme">
          <h3>动效强度</h3>
          <div className="settings-theme-choices" role="radiogroup" aria-label="动效激进程度">
            {OPUS_MOTION_INTENSITIES.map((item, index) => {
              const label = item.id === 'calm' ? `${item.label}（默认）` : item.label;
              const checked = intensity === item.id;
              return (
                <button
                  type="button"
                  key={item.id}
                  ref={(node) => {
                    intRefs.current[index] = node;
                  }}
                  role="radio"
                  aria-label={label}
                  aria-checked={checked}
                  disabled={isOff}
                  title={item.note}
                  tabIndex={checked ? 0 : -1}
                  className="settings-theme-choice"
                  data-settings-intensity={item.id}
                  onClick={() => setOpusMotionIntensity(item.id)}
                  onKeyDown={(event) => {
                    const next =
                      event.key === 'ArrowRight' || event.key === 'ArrowDown'
                        ? (index + 1) % OPUS_MOTION_INTENSITIES.length
                        : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
                          ? (index + OPUS_MOTION_INTENSITIES.length - 1) % OPUS_MOTION_INTENSITIES.length
                          : event.key === 'Home'
                            ? 0
                            : event.key === 'End'
                              ? OPUS_MOTION_INTENSITIES.length - 1
                              : null;
                    if (next === null) return;
                    event.preventDefault();
                    setOpusMotionIntensity(OPUS_MOTION_INTENSITIES[next].id);
                    intRefs.current[next]?.focus();
                  }}
                >
                  <span className="settings-theme-label">{label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="settings-interface-theme opus-bw-slider-group">
          <div className="opus-bw-slider-row">
            <SliderNumberInput
              className="opus-bw-slider"
              label="动效边框粗细"
              ariaLabel="动效边框粗细（像素）"
              testId="settings-border-width-slider"
              min={OPUS_BORDER_WIDTH_MIN}
              max={OPUS_BORDER_WIDTH_MAX}
              step={OPUS_BORDER_WIDTH_STEP}
              unit="px"
              size="xs"
              value={borderWidth}
              disabled={isOff}
              onChange={(next) => setOpusBorderWidth(next)}
            />
            <span hidden data-testid="settings-border-width-value">
              {borderWidth.toFixed(1)} px
            </span>
            {borderWidth !== OPUS_BORDER_WIDTH_DEFAULT && (
              <button
                type="button"
                className="opus-bw-reset"
                disabled={isOff}
                onClick={() => setOpusBorderWidth(OPUS_BORDER_WIDTH_DEFAULT)}
              >
                默认 2.0
              </button>
            )}
          </div>
        </div>

        <div
          className="opus-motion-demo-box opus-relay-demo-outer"
          data-has-live-child={!isOff ? 'true' : undefined}
          aria-label="动效即时预览（非真实计算）"
        >
          <div className="opus-motion-demo-hd">
            <span>动效与算态实时预览（示意，非真实计算）</span>
            <div className="opus-motion-demo-tools">
              <button
                type="button"
                className="opus-demo-tool-btn"
                data-demo-role="measure"
                aria-pressed={demoTool === 'measure'}
                onClick={() => setDemoTool('measure')}
              >
                B 键长
              </button>
              <button
                type="button"
                className="opus-demo-tool-btn"
                data-demo-role="select"
                aria-pressed={demoTool === 'select'}
                onClick={() => setDemoTool('select')}
              >
                框选 R
              </button>
              <button
                type="button"
                className="opus-demo-tool-btn"
                data-demo-role="freeze"
                aria-pressed={demoTool === 'freeze'}
                onClick={() => setDemoTool('freeze')}
              >
                冻结 F
              </button>
            </div>
          </div>
          <div className="opus-relay-demo-grid" data-testid="opus-relay-demo-grid">
            {(['采样 1 · 高温 MD', '采样 2 · Metadynamics', '第 1 级 · GFN2 优化'] as const).map((name, idx) => {
              const state = idx < relayActiveIdx ? 'completed' : idx === relayActiveIdx ? 'running' : 'queued';
              return (
                <button
                  key={name}
                  type="button"
                  className="opus-relay-demo-card"
                  data-compute-state={state}
                  data-running={!isOff && state === 'running' ? 'true' : undefined}
                  onClick={() => setRelayActiveIdx(idx as 0 | 1 | 2)}
                >
                  <div className="opus-relay-demo-card-hd">
                    <strong>{name}</strong>
                    <span className="opus-compute-state-pill" data-state={state}>
                      {state === 'completed' ? '✓ 已完成' : state === 'running' ? '● 计算中' : '⏳ 等待中'}
                    </span>
                  </div>
                  <div className="opus-compute-track" data-state={state}>
                    <span
                      className="opus-compute-fill"
                      data-state={state}
                      style={{ width: state === 'completed' ? '100%' : state === 'running' ? '64%' : '0%' }}
                    />
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      </section>

      <section className="sy-settings-card settings-interface settings-interface-card" aria-label="界面字体">
        <div className="settings-interface-theme" data-testid="settings-font-presets">
          <h3>界面字体（本机离线 · 当前：{currentFont.short}）</h3>
          <div className="settings-font-preset-note">{currentFont.pairing} — {currentFont.note}</div>
          <div className="settings-theme-choices settings-font-choices" role="radiogroup" aria-label="界面字体">
            {OPUS_FONT_PRESETS.map((item) => {
              const checked = fontPreset === item.id;
              return (
                <button
                  type="button"
                  key={item.id}
                  role="radio"
                  aria-checked={checked}
                  title={`${item.pairing} — ${item.note}`}
                  className="settings-theme-choice settings-font-choice"
                  data-settings-font={item.id}
                  onClick={() => setOpusFontPreset(item.id)}
                >
                  <span className="settings-theme-label" style={{ fontFamily: item.uiFamily }}>{item.short}</span>
                </button>
              );
            })}
          </div>
        </div>
      </section>
    </div>
  );
}
