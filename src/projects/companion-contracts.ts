import type { SurfaceContext } from '../results/surface-contracts';

export type ProjectCompanionRole = 'output' | 'orcaJson' | 'orcaCis';
export interface ProjectCompanionFile { role: ProjectCompanionRole; name: string; revision: string; bytes: number }
export interface ProjectCompanionDescription { sourceId: string; context: SurfaceContext; files: ProjectCompanionFile[] }
export interface ProjectCompanionBundleSnapshot extends Omit<ProjectCompanionDescription,'files'> { files: (ProjectCompanionFile & { chunks: { assetId: string; bytes: number }[] })[] }
export interface RawProjectCompanionClassification {
 kind:'cis'|'orca-json';rawReadable:true;originVerified:true;unambiguous:true;scientificState:'unknown';evidence:string[];
}
export type RawProjectCompanionOrigin = {kind:'fixed-external-run';snapshotId:string;taskId:string;runId:string;libraryId:string;outputArtifactId:string}
 | {kind:'fixed-external-source-set';snapshotId:string;taskId:string;runId:null;libraryId:string;outputArtifactId:string;sourceSetId:string;sourceVersion:string}
 | {kind:'explicit-user-selection';snapshotId:string;outputSourceId:string};
export interface RawProjectCompanionDescription {
 schema:1;sourceId:string;output:{name:string;bytes:number;revision:string};
 origin:RawProjectCompanionOrigin;
 files:{candidateId:string;artifactId:string;role:'orcaJson'|'orcaCis';name:string;bytes:number;revision:string;sourceIdentity:Record<string,unknown>;classification:RawProjectCompanionClassification}[];
}
export interface ProjectRawCompanionBundleSnapshot extends Omit<RawProjectCompanionDescription,'files'> {
 files:(RawProjectCompanionDescription['files'][number]&{chunks:{assetId:string;bytes:number}[]})[];
}
export interface ProjectCompanionBridge {
 describeExcitationProjectCompanions?(sessionId: string): Promise<ProjectCompanionDescription | null>;
 readExcitationProjectCompanion?(sessionId: string, role: ProjectCompanionRole, start: number, end: number): Promise<Uint8Array>;
 releaseExcitationProjectCompanions?(sessionId: string): Promise<{ released: boolean }>;
 beginProjectCompanionBundle?(request: { files: ProjectCompanionFile[];mode?:'explicit-raw-candidates-v1' }): Promise<{ bundleId: string }>;
 appendProjectCompanionBundle?(bundleId: string, role: ProjectCompanionRole, start: number, bytes: Uint8Array): Promise<{ written: number }>;
 commitProjectCompanionBundle?(bundleId: string): Promise<{ bundleId: string; sourceToken: string }>;
 abortProjectCompanionBundle?(bundleId: string): Promise<{ closed: boolean }>;
 closeProjectCompanionBundle?(bundleId: string): Promise<{ closed: boolean }>;
}
