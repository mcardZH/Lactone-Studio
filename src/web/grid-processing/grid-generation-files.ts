import {getAnalysisProjectGeneration,subscribeAnalysisProjectState} from '../../projects/analysis-state';
import type {GridGenerationSource} from '../../results/grid-processing/generation-contracts';
import type {GridFileIdentity} from './grid-generation-draft';

export interface GridFileBinding {
  name:string;
  identity:GridFileIdentity;
  source:GridGenerationSource;
  close?():Promise<unknown>;
}
const files=new Map<string,GridFileBinding>();
let project=getAnalysisProjectGeneration();

function retire(binding:GridFileBinding|undefined) {
  if(binding?.close)void binding.close().catch(error=>console.warn('Grid source release', error));
}
function synchronizeProject(){
  const next=getAnalysisProjectGeneration();
  if(project===next)return;
  project=next;
  for(const value of files.values())retire(value);
  files.clear();
}
subscribeAnalysisProjectState(synchronizeProject);
export function gridGenerationFile(id:string) {
  synchronizeProject();
  return files.get(id);
}
export function bindGridGenerationFile(id:string, file?:GridFileBinding){
  synchronizeProject();
  const old=files.get(id);
  if(file)files.set(id,file);else files.delete(id);
  if(old!==file)retire(old);
}
