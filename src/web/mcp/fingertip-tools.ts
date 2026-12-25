import { FINGERTIP_PRESETS } from '../../modeling/fingertip/contracts';
import type { FingertipMcpAdopt, FingertipMcpConfigure, FingertipMcpDrag, FingertipMcpPort, FingertipMcpRead, FingertipMcpRun } from './fingertip-port';
import { objectSchema, toolError, type McTool } from './types';

const text = { type: 'string', minLength: 1 };
const integer = { type: 'integer' };
const nonnegativeInteger = { type: 'integer', minimum: 0 };
const number = (description?: string) => ({ type: 'number', ...(description ? { description } : {}) });
const bool = { type: 'boolean' };
const list = (items: Record<string, unknown>) => ({ type: 'array', items });
const vector = (items: Record<string, unknown>, description?: string) => ({
  ...list(items), minItems: 3, maxItems: 3, ...(description ? { description } : {}),
});
const atomIds = { ...list(text), description: 'Stable native atom IDs from model_read, in the action-specific order.' };
const images = { ...list(vector(integer)), description: 'Integer lattice images in the same order as the corresponding atoms.' };
const direction = vector(number(), 'Cartesian direction vector.');
const positionAngstrom = vector(number(), 'Cartesian coordinate in Å, on the source model coordinate chart.');
const preset = { enum: Object.keys(FINGERTIP_PRESETS) };
const mode = { enum: ['md', 'optimize'] };
const color = { type: 'string', description: 'Canvas color for this object.' };
const target = objectSchema({ modelRef: text, documentEpoch: text, revision: nonnegativeInteger }, ['modelRef', 'documentEpoch', 'revision']);
const configured = { target, expectedConfigurationRevision: nonnegativeInteger };
const ownedRun = { target, runId: text };
const frameIndex = { ...nonnegativeInteger, description: 'Zero-based source index. Pass sourceFrame when the hand gesture can replace that index.' };
const sourceFrame = {
  ...objectSchema({ runId: text, frameId: text, segmentId: text }, ['runId', 'frameId']),
  description: 'Stable sourceFrame returned by es_fingertip_read or frames_select for the actual frame and segment.',
};
const exactFrame = { frameIndex, sourceFrame };
const requiresFrame = { anyOf: [{ required: ['frameIndex'] }, { required: ['sourceFrame'] }] };

const group = objectSchema({ id: text, name: { type: 'string' }, atoms: atomIds, images }, ['id', 'name', 'atoms']);
const load = objectSchema({ id: text, name: { type: 'string' }, color, group: text, direction,
  kind: { enum: ['constant', 'target', 'displacement', 'spring'], description: 'Applied force, legacy target-load spring, prescribed displacement, or staged moving spring reference.' },
  force: number('Total group force or legacy target-load force limit in pN.'),
  target: number('Signed total displacement in Å of the loaded group or moving spring reference.'),
  ramp: number('Legacy MD target arrival time or time to remove a constant applied force, in ps.'),
  stiffness: { ...number('Moving spring stiffness in eV/Å².'), minimum: 0 },
}, ['id', 'group', 'direction', 'kind', 'force', 'target', 'ramp']);
const wall = objectSchema({ id: text, name: { type: 'string' }, color, shape: { enum: ['plane', 'sphere', 'cylinder'] },
  direction: vector(number(), 'Inward plane normal or cylinder axis.'),
  position: number('Signed initial plane offset from center in Å.'), center: positionAngstrom,
  image: vector(integer, 'Reference lattice image.'), miller: vector(integer, 'Miller indices for repeats along a lattice plane.'),
  speed: number('Wall speed or velocity limit in Å/ps.'), travel: number('Travel in Å.'),
  force: number('Target or limiting contact force in pN.'), stiffness: number('Soft-wall stiffness in eV/Å².'), radius: number('Radius in Å.'),
  mode: { enum: ['speed', 'force', 'distance', 'static'] }, repeat: { enum: ['local', 'lattice'] },
  duration: number('Time to reach the prescribed travel or radius in ps for MD.'),
  targetRadius: number('Final spherical radius in Å.'),
  atoms: { ...atomIds, description: 'Stable affected atom IDs. An empty list uses all source atoms.' }, images,
}, ['id', 'shape', 'direction', 'position', 'center', 'image', 'miller', 'speed', 'travel', 'force', 'stiffness', 'radius', 'mode', 'repeat', 'atoms']);
const springFields = { id: text, name: { type: 'string' }, color, atoms: atomIds, images,
  anchor: positionAngstrom, stiffness: { ...number('Harmonic stiffness in eV/Å².'), minimum: 0 } };
const spring = { oneOf: [
  objectSchema({ ...springFields, mode: {const:'per-atom', description:'Each site retains its own initial Cartesian reference throughout the trajectory.'} },
    ['id','name','atoms','mode','stiffness']),
  objectSchema({ ...springFields, mode: {const:'centroid', description:'Fixed anchor for the mass centroid. Omitted mode preserves the same behavior.'} },
    ['id','name','atoms','anchor','stiffness']),
] };
const measurementProperties = { id: text, label: { type: 'string' }, type: { enum: ['B', 'A', 'D'] }, atomIds, images };
const measurement = objectSchema(measurementProperties, ['id', 'type', 'atomIds']);
const restraint = objectSchema({ ...measurementProperties,
  value: number('Target bond length in Å, or angle or dihedral in degrees.'),
  stiffness: number('Stiffness in eV/Å² for B and eV/rad² for A or D.'),
}, ['id', 'type', 'atomIds', 'value', 'stiffness']);
const card = objectSchema({ id: text, preset, mode, groups: list(group), loads: list(load), walls: list(wall), frozen: atomIds,
  springs: list(spring), restraints: list(restraint),
  steps: { type: 'integer', minimum: 1, description: 'Shared loading stage count for stepwise optimization and staged MD with a position-reference load.' },
  optimizer: {enum:['lbfgs','fire2','tric-rfo','tric','sqnm','bfgs','precon-exp']},
  relax: {type:'integer',minimum:1,description:'Maximum relaxation steps per deformation frame.'},
  loadingSchedule: { const: 'staged-v1', description: 'Explicit staged loading protocol. An omitted field on a retained legacy card preserves its original schedule.' },
  temperature: number('Temperature in K.'), duration: number('Duration in ps.'), intervalFs: number('Retained frame interval in fs.'),
  integrationStepFs: { ...number('Positive integration step in fs. New cards default to 2 fs. Omit to keep the current card setting.'), exclusiveMinimum: 0 },
  hydrogenTreatment: { enum: ['mass-4', 'shake-xh', 'natural'], description: 'Hydrogen masses/constraints: 4 amu with free X–H bonds, 1 amu with X–H SHAKE, or natural masses with free X–H bonds. Omit to keep the current card setting.' },
  thermostat: { enum: ['v-rescale', 'off'], description: 'Staged MD heat bath. v-rescale uses stochastic velocity rescaling; off evolves without a thermostat.' },
  thermostatTimeConstantFs: { ...number('Velocity-rescaling thermostat relaxation time in fs.'), exclusiveMinimum: 0 },
  seed: { ...nonnegativeInteger, maximum: 2 ** 32 - 1, description: 'Optional unsigned 32-bit seed for MD initialization and stochastic evolution.' },
  legacyOutputAligned: { const: true, description: 'Carry forward true only when present on a read-back legacy card. Legacy cards use the original recording-aligned integration schedule.' },
}, ['id', 'preset', 'groups', 'loads', 'walls', 'frozen', 'temperature', 'duration', 'intervalFs']);

const settings = objectSchema({ follow: { enum: ['fixed', 'spring', 'internal'] }, motion: { enum: ['move', 'turn'] },
  guide: { enum: ['free', 'axis', 'plane'] }, axis: { enum: ['x', 'y', 'z'] }, step: number('Distance per drag step in Å.'),
  angle: number('Angle per drag step in degrees.'),
  relax: { ...nonnegativeInteger, description: 'Maximum relaxation steps per drag increment. New settings default to 15, with a soft budget based on observed step cost.' },
  adaptiveBudget: {type:'boolean',description:'Adjust the interaction budget from measured physical and relaxation-step times.'},
  interactiveBudgetMs: {type:'number', exclusiveMinimum:0, description:'Soft interaction budget in milliseconds, checked at feasible accepted points.'},
  releaseOptimizer: {enum:['lbfgs','fire2','tric','tric-rfo','sqnm','bfgs','precon-exp']},
  finalRelax: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER,
    description: 'Maximum final relaxation steps after normal release. New settings default to 500.' },
  optimizer: { enum: ['lbfgs','fire2','tric','tric-rfo','sqnm','bfgs','precon-exp'], description: 'Relaxation optimizer used during drag.' },
  convergencePreset: { enum: ['loose', 'medium', 'tight', 'custom'], description: 'Force convergence threshold preset.' },
  fmaxHartreePerBohr: { ...number('Custom force convergence threshold in Hartree/bohr.'), exclusiveMinimum: 0 },
  maxOptimizerStep: { ...number('Maximum optimizer step in Å.'), exclusiveMinimum: 0 },
  grip: atomIds, gripImages: images,
  stiffness: number('Spring stiffness in eV/Å².'), coordinate: { enum: ['B', 'A', 'D'] },
  target: number('Internal-coordinate target in Å for B and degrees for A or D.'), coordinateIds: atomIds, coordinateImages: images, ccd: bool,
}, ['follow', 'motion', 'guide', 'axis', 'step', 'angle', 'relax', 'grip', 'stiffness', 'coordinate', 'target', 'coordinateIds', 'ccd']);
const finger = objectSchema({ id: text, settings, frozen: atomIds,
  walls: list(wall), springs: list(spring), restraints: list(restraint),
}, ['id', 'settings', 'frozen']);

function form(key: 'action' | 'type', value: string, fields: Record<string, unknown> = {}, required = Object.keys(fields)) {
  return objectSchema({ [key]: { const: value }, ...fields }, [key, ...required]);
}

const configurationEdit = { oneOf: [
  form('type', 'add-card', { preset, mode }, []),
  form('type', 'set-preset', { taskId: text, preset }),
  form('type', 'edit-card', { card }),
  form('type', 'edit-finger', { finger }),
  form('type', 'remove-card', { taskId: text }),
  form('type', 'activate', { taskId: text }),
  form('type', 'enable-finger', { enabled: bool }),
  form('type', 'undo'), form('type', 'redo'), form('type', 'undo-drag'),
] };
const readModel = { modelRef: text, documentEpoch: text };
const readRun = { ...readModel, runId: text };
const runPage = { offset: nonnegativeInteger, limit: { type: 'integer', minimum: 1 } };
const restart = { ...ownedRun, expectedConfigurationRevision: nonnegativeInteger, card, sourceFrame };
const measurements = list(measurement);
const gestureId = { ...text, description: 'Native gesture ID from the start receipt. Use it with the stable trajectory runId.' };
const trackedDrag = { ...ownedRun, gestureId };

export function fingertipTools(getPort: () => FingertipMcpPort | undefined): McTool[] {
  function port() {
    const current = getPort();
    if (!current) throw toolError('UNAVAILABLE', '指尖建模工作台接口尚未就绪。');
    return current;
  }
  // The workspace dispatcher validates these same advertised schemas before each call.
  return [{
    name: 'es_fingertip_read',
    description: 'Read the fingertip workspace, retained runs, gesture state and next-run drafts. Within a run, select frameIndex or sourceFrame to read original coordinates, energies and the frame’s own segment input and provenance. Staged loading reports its actual stage in frame.measures.loadingStage. A release relaxation can add a separate frame at the same displacement. Carry sourceFrame into snapshots or frame-based edits.',
    inputSchema: { ...objectSchema({ ...readRun, ...runPage, ...exactFrame }), oneOf: [
      objectSchema(readModel),
      objectSchema({ ...readRun, ...runPage }, ['runId']),
      { ...objectSchema({ ...readRun, ...exactFrame }, ['runId']), ...requiresFrame },
    ] },
    call: (args, call) => port().read(args as FingertipMcpRead, call),
  }, {
    name: 'es_fingertip_configure',
    description: 'Update the fingertip workspace using the same edits as its controls. Read target and configurationRevision first. Use add-card with mode md or optimize for a blank card, and edit-card or edit-finger with the complete object and its stable IDs. The fingertip task includes drag and release relaxation settings. Preserve unchanged values from readback. undo-drag can cancel and roll back the newest gesture.',
    inputSchema: objectSchema({ ...configured, edit: configurationEdit }, ['target', 'expectedConfigurationRevision', 'edit']),
    call: (args, call) => port().configure(args as unknown as FingertipMcpConfigure, call),
  }, {
    name: 'es_fingertip_run',
    description: 'Start, continue or recalculate native MD or stepwise optimization. Pass the submission receipt’s wait.arguments to es_run_wait for the exact new segment. edit-next-run saves a shared trajectory draft; use the returned sourceFrame for a frame-based draft. stop requests native stop. Use es_fingertip_read for settings and frame details.',
    inputSchema: { ...objectSchema({ ...restart, taskId: text, measurements,
      action: { enum: ['start', 'continue', 'recalculate', 'edit-next-run', 'stop', 'set-measurements'] } }, ['target', 'action']),
      oneOf: [
        form('action', 'start', { ...configured, taskId: text }),
        form('action', 'continue', restart, ['target', 'runId', 'expectedConfigurationRevision']),
        form('action', 'recalculate', restart, ['target', 'runId', 'expectedConfigurationRevision']),
        form('action', 'edit-next-run', restart, ['target', 'runId', 'expectedConfigurationRevision', 'card']),
        form('action', 'stop', ownedRun),
        form('action', 'set-measurements', { ...ownedRun, measurements }),
      ] },
    call: (args, call) => port().run(args as unknown as FingertipMcpRun, call),
  }, {
    name: 'es_fingertip_drag',
    description: 'Begin a native drag using the specified atom IDs or current grip or selection. Send Cartesian positions in Å using the returned runId and gestureId. release finishes the accepted move and final relaxation. Pass the release receipt’s wait.arguments to es_run_wait for that gesture. cancel requests native cancellation of the same gesture.',
    inputSchema: { ...objectSchema({ ...configured, runId: text, gestureId, atomIds, images, positionAngstrom,
      action: { enum: ['start', 'target', 'release', 'cancel'] } }, ['target', 'action']), oneOf: [
      form('action', 'start', { ...configured, atomIds, images, positionAngstrom }, ['target', 'expectedConfigurationRevision', 'positionAngstrom']),
      form('action', 'target', { ...trackedDrag, positionAngstrom }, ['target', 'runId', 'positionAngstrom']),
      form('action', 'release', trackedDrag, ['target', 'runId']), form('action', 'cancel', trackedDrag, ['target', 'runId']),
    ] },
    call: (args, call) => port().drag(args as unknown as FingertipMcpDrag, call),
  }, {
    name: 'es_fingertip_snapshot',
    description: 'Create an independent editable snapshot of the exact accepted frame, including its sealed recipe, electronic state and freeze settings. Pass the returned sourceFrame for mutable fingertip trajectories; frameIndex alone remains available for immutable frame numbering.',
    inputSchema: { ...objectSchema({ ...ownedRun, ...exactFrame }, ['target', 'runId']), ...requiresFrame },
    call: (args, call) => port().snapshot(args as unknown as FingertipMcpAdopt, call),
  }, {
    name: 'es_fingertip_adopt',
    description: 'Compatibility name for es_fingertip_snapshot. Create a new editable snapshot from the exact retained frame.',
    inputSchema: { ...objectSchema({ ...ownedRun, ...exactFrame }, ['target', 'runId']), ...requiresFrame },
    call: (args, call) => port().adopt(args as unknown as FingertipMcpAdopt, call),
  }];
}
