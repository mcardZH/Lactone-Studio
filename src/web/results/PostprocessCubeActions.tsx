import { useEffect, useState } from 'react';
import { addPostprocessCubeField, publishPostprocessCubeFields, type PostprocessCubePublication } from '../../projects/postprocess-cube-fields';
import { getAnalysisProjectGeneration } from '../../projects/analysis-state';
import { InputSettingsAction } from '../InputSettingsLayout';
import { useAnalysisFeedback } from './AnalysisFeedback';

export function PostprocessCubeActions({ analysisId, fields, onStatus }: {
  analysisId?: string;
  fields: readonly PostprocessCubePublication[];
  onStatus?(message: string): void;
}) {
  const [pending, setPending] = useState(false);
  const { notify, feedback } = useAnalysisFeedback();
  const report = onStatus ?? notify;
  useEffect(() => {
    if (analysisId && fields.length) publishPostprocessCubeFields(analysisId, fields);
  }, [analysisId, fields]);
  if (!analysisId || !fields.length) return null;
  const owner = analysisId;
  async function add(publication: PostprocessCubePublication) {
    const generation = getAnalysisProjectGeneration();
    setPending(true);
    try {
      const [id] = publishPostprocessCubeFields(owner, [publication]);
      if (!id) return;
      const added = await addPostprocessCubeField(id);
      if (generation === getAnalysisProjectGeneration()) report(added.alias + ' · ' + added.name + ' 已加入材料库。');
    } catch (error) {
      if (generation === getAnalysisProjectGeneration()) report(error instanceof Error ? error.message : String(error));
    } finally {
      setPending(false);
    }
  }
  return <>{fields.map(publication => {
    const name = publication.name ?? publication.field.functionLabel;
    return <InputSettingsAction key={publication.field.id} disabled={pending}
      ariaLabel={`将 ${name} 加入材料库`} onClick={() => void add(publication)}>
      {fields.length > 1 ? `将${name}加入材料库` : '加入材料库'}
    </InputSettingsAction>;
  })}{!onStatus && feedback}</>;
}
