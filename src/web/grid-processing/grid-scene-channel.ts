import type {GridViewportScene} from './grid-view';

/** Geometry for the model document changes much less often than the overlays.
 * The viewport subscribes to every scene. The workspace only observes the
 * presence of a scene and, for an empty document, the chosen field's atoms. */
export function createGridSceneChannel(showFieldAtoms: boolean) {
  let scene:GridViewportScene | undefined;
  const listeners=new Set<()=>void>();
  const geometryListeners=new Set<()=>void>();
  const geometry=()=>scene === undefined ? undefined : showFieldAtoms ? scene.structure ?? null : null;
  function subscribe(list:Set<()=>void>, listener:()=>void) {
    list.add(listener);
    return ()=>{list.delete(listener);};
  }
  return {
    getSnapshot:()=>scene,
    subscribe:(listener:()=>void)=>subscribe(listeners,listener),
    getGeometry:geometry,
    subscribeGeometry:(listener:()=>void)=>subscribe(geometryListeners,listener),
    publish(next:GridViewportScene | undefined) {
      if(scene===next)return;
      const previous=geometry();
      scene=next;
      if(previous!==geometry())for(const listener of geometryListeners)listener();
      for(const listener of listeners)listener();
    },
  };
}
export type GridSceneChannel = Pick<ReturnType<typeof createGridSceneChannel>, 'getSnapshot'|'subscribe'>;
