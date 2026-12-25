import { forwardRef, useCallback, useEffect, useRef, type InputHTMLAttributes } from 'react';
import './numeric-input.css';
import {adaptiveNumericStep} from './numeric-step';

export type NumericInputSize = 'xs' | 'sm' | 'md' | 'lg';

export interface NumericInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'size'> {
  /** Opt in only when increment/decrement has a meaningful discrete unit. */
  stepper?: boolean;
  /** Base display increment; smaller decimal values retain their current precision. */
  adaptiveStep?: number;
  /** Semantic width tier (`xs`=5.2em, `sm`=6.2em, `md`=7.6em, `lg`=9.4em). */
  size?: NumericInputSize;
}

/** Keep native number parsing/validation; a scientific step is not a UI increment. */
const NumericInput = forwardRef<HTMLInputElement, NumericInputProps>(function NumericInput(
  { stepper = false, adaptiveStep, size, className, onKeyDown, ...props }, forwardedRef,
) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const ref = useCallback((input: HTMLInputElement | null) => {
    inputRef.current = input;
    if (typeof forwardedRef === 'function') return forwardedRef(input);
    if (forwardedRef) forwardedRef.current = input;
  }, [forwardedRef]);
  useEffect(() => {
    const input = inputRef.current;
    if (!input || stepper) return;
    // React's delegated wheel listener is passive. A local, non-passive listener
    // prevents native stepping without blurring the current editing field.
    const preventStep = (event: WheelEvent) => {
      if (input.ownerDocument.activeElement === input) event.preventDefault();
    };
    input.addEventListener('wheel', preventStep, { passive: false });
    return () => input.removeEventListener('wheel', preventStep);
  }, [stepper]);
  const adaptive=stepper&&adaptiveStep!==undefined;
  const increment=(direction:1|-1)=>{
    const input=inputRef.current;if(!input||props.disabled||props.readOnly)return;
    const previous=input.value;
    let next:string|null;
    if(adaptiveStep!==undefined)next=adaptiveNumericStep(previous,direction,adaptiveStep,props.min,props.max);
    else{
      try{if(direction>0)input.stepUp();else input.stepDown();next=input.value;input.value=previous;}
      catch{return;}
    }
    if(next===null||next===previous)return;
    const win=input.ownerDocument.defaultView as (Window & typeof globalThis)|null;if(!win)return;
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype,'value')?.set?.call(input,next);
    input.dispatchEvent(new win.Event('input',{bubbles:true}));
  };
  const { style, ...inputProps } = props;
  const wrapperStyle = style?.width !== undefined || style?.minWidth !== undefined || style?.maxWidth !== undefined
    ? { width: style.width, minWidth: style.minWidth, maxWidth: style.maxWidth }
    : undefined;
  const innerStyle = wrapperStyle
    ? { ...style, width: undefined, minWidth: undefined, maxWidth: undefined }
    : style;
  const control=<input {...inputProps} style={innerStyle} ref={ref} type="number" data-numeric-stepper={stepper ? 'enabled' : 'disabled'}
    data-numeric-size={size}
    step={adaptive?'any':props.step}
    className={[className, 'numeric-input-direct'].filter(Boolean).join(' ')}
    onKeyDown={event => {
      onKeyDown?.(event);
      if(adaptive&&!event.defaultPrevented&&!event.nativeEvent.isComposing&&(event.key==='ArrowUp'||event.key==='ArrowDown')){event.preventDefault();increment(event.key==='ArrowUp'?1:-1);return;}
      if (!stepper && !event.nativeEvent.isComposing && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) event.preventDefault();
    }}/>;
  if(!stepper)return control;
  return <span className="numeric-adaptive" data-numeric-size={size} style={wrapperStyle}>{control}<span className="numeric-adaptive-arrows"><button type="button" tabIndex={-1} aria-label={`增大${props['aria-label']??'数值'}`} disabled={props.disabled||props.readOnly} onPointerDown={event=>{event.preventDefault();event.stopPropagation();}} onClick={event=>{event.stopPropagation();increment(1);}}><span className="numeric-stepper-chevron is-up" aria-hidden="true"/></button><button type="button" tabIndex={-1} aria-label={`减小${props['aria-label']??'数值'}`} disabled={props.disabled||props.readOnly} onPointerDown={event=>{event.preventDefault();event.stopPropagation();}} onClick={event=>{event.stopPropagation();increment(-1);}}><span className="numeric-stepper-chevron is-down" aria-hidden="true"/></button></span></span>;
});

export default NumericInput;
