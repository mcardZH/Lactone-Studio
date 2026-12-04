import { useRef } from 'react';
import type { InterfaceTheme } from './interface-theme-preferences';
import {
  OPUS_ENHANCED_EDITIONS,
  SKIN_TO_NATIVE_THEME,
  setOpusVisualEdition,
  useOpusVisualEdition,
  type OpusEnhancedEdition,
} from './opus-review-edition';

export default function InterfaceThemeControl({value:_value,onChange}:{value:InterfaceTheme;onChange(value:InterfaceTheme):void}){
  const controls=useRef<Array<HTMLButtonElement|null>>([]);
  const opusEdition=useOpusVisualEdition();
  const skins = OPUS_ENHANCED_EDITIONS;
  const selectSkin = (skinId: OpusEnhancedEdition) => {
    setOpusVisualEdition(skinId);
    onChange(SKIN_TO_NATIVE_THEME[skinId]);
  };
  return <div className="settings-theme-choices" role="radiogroup" aria-label="界面配色">{skins.map((skin,index)=>{
    const label = skin.id === 'spatial' ? `${skin.short}（默认）` : skin.short;
    const checked = opusEdition === skin.id;
    return <button
      type="button" key={skin.id} ref={node=>{controls.current[index]=node;}} role="radio" aria-label={label} aria-checked={checked}
      title={skin.tag} tabIndex={checked?0:-1} className="settings-theme-choice" data-theme-choice={skin.id} onClick={()=>selectSkin(skin.id)}
      onKeyDown={event=>{
        const next=event.key==='ArrowRight'||event.key==='ArrowDown'?(index+1)%skins.length:event.key==='ArrowLeft'||event.key==='ArrowUp'?(index+skins.length-1)%skins.length:event.key==='Home'?0:event.key==='End'?skins.length-1:null;
        if(next===null)return;event.preventDefault();selectSkin(skins[next].id);controls.current[next]?.focus();
      }}>
      <span className="settings-theme-swatch" data-theme-preview={skin.id} aria-hidden="true"><i/><i/><i/></span>
      <span className="settings-theme-label">{label}</span>
    </button>;
  })}</div>;
}
