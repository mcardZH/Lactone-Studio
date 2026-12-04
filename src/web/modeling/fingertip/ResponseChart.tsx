import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Vector3 } from '../../../core/types';
import type { ScientificPlotViewport } from '../../../results/scientific-plot';
import {
	type FingertipAction,
	type FingertipFrame,
	type FingertipRun,
	type FingertipRequest,
} from '../../../modeling/fingertip/contracts';
import { builderCoordinateValue } from '../../../core/builder-geometry';
import { fingertipFrameStructure } from '../../../modeling/fingertip/controller';
import { useProjectState } from '../../../projects/ui-state';
import { InputSettingsCard, InputSettingsField, InputSettingsRow } from '../../InputSettingsFields';
import { InputSettingsAction } from '../../InputSettingsLayout';
import ScientificPlot, { type ScientificPlotSeries } from '../../results/ScientificPlot';
import { usePlotFigure } from '../../results/scientific-plot-figure';
import { AtomField, type RequestFingertipSelection } from './forms';
import {
	coordinateReader,
	gyrationReader,
	unwrapDegrees,
	type AtomScope,
	type MeasureCoordinate,
	type Gyration,
} from './trajectory-observations';
import { createFingertipPointProjection, fingertipPlotSegmentRequests, fingertipResponseText, framePosition,
	fingertipTrajectoryPlotSource, nearestFingertipPlotPoint, sampleFingertipEnergy, useFingertipPlotFrames, type FingertipPlotLine } from './result-presentation';
import { fingertipObjectColor } from './CanvasGeometry';

export interface ResultSelectionProps {
	canvasFocus?: { id: string; kind: string; serial?: number };
	requestSelection?: RequestFingertipSelection;
	confirmSelection?(): void;
	cancelSelection?(): void;
	selectionActive?: boolean;
	workspacePlayback?: boolean;
}
type Coordinate = MeasureCoordinate & { id: string; name: string; reference?(frame: FingertipFrame): number | null };
type Channel = {
	id: string;
	label: string;
	plotLabel: string;
	plotQuantity: string;
	unit: string;
	owner?: string;
	color?: string;
	read(frame: FingertipFrame): number | null;
	torsion?: boolean;
	segmentRelative?: boolean;
	reference?(frame: FingertipFrame): number | null;
};
type QuantityLabel = [page: string, unit: string, plot: string];
const labels: Record<string, QuantityLabel> = {
	displacementAngstrom: ['实际位移', 'Å', 'Displacement'],
	targetAngstrom: ['目标位移', 'Å', 'Target Displacement'],
	totalStretchAngstrom: ['双端总伸长', 'Å', 'Total Extension'],
	forcePN: ['驱动力', 'pN', 'Driving Force'],
	forceEVPerAngstrom: ['驱动力', 'eV/Å', 'Driving Force'],
	constraintDrivingForceEVPerAngstrom: ['约束驱动力', 'eV/Å', 'Constraint Driving Force'],
	gapAngstrom: ['对墙间距', 'Å', 'Wall Separation'],
	thicknessAngstrom: ['沿法向厚度', 'Å', 'Normal Thickness'],
	farthestDistanceAngstrom: ['最远原子距离', 'Å', 'Farthest Atom Distance'],
	positionAngstrom: ['墙位置', 'Å', 'Wall Position'],
	radiusAngstrom: ['实际半径', 'Å', 'Radius'],
	travelAngstrom: ['推进距离', 'Å', 'Wall Travel'],
	contactForcePN: ['接触反力', 'pN', 'Contact Force'],
	contactForceEVPerAngstrom: ['接触反力', 'eV/Å', 'Contact Force'],
	contactCount: ['接触原子数', '个', 'Contact Count'],
	penetrationAngstrom: ['最大穿透', 'Å', 'Maximum Penetration'],
	speedAngstromPerPs: ['推进速度', 'Å/ps', 'Wall Speed'],
	temperatureK: ['温度', 'K', 'Temperature'],
	loadingStage: ['加载级', '个', 'Loading Stage'],
	workHartree: ['累计做功', 'Eₕ', 'Accumulated Work'],
	constantForceActive: ['恒力已施加', '个', 'Constant Force Active'],
	radiusOfGyrationAngstrom: ['总 Rg', 'Å', 'Radius of Gyration'],
	radiusOfGyrationXAngstrom: ['沿 X 的 Rg', 'Å', 'X Radius of Gyration'],
	radiusOfGyrationYAngstrom: ['沿 Y 的 Rg', 'Å', 'Y Radius of Gyration'],
	radiusOfGyrationZAngstrom: ['沿 Z 的 Rg', 'Å', 'Z Radius of Gyration'],

	distanceAngstrom: ['锚点距离', 'Å', 'Anchor Distance'],
	maxDisplacementAngstrom: ['最大位移', 'Å', 'Maximum Displacement'],
	rmsDisplacementAngstrom: ['均方根位移', 'Å', 'RMS Displacement'],
	maxRestoringForceEVPerAngstrom: ['最大恢复力', 'eV/Å', 'Maximum Restoring Force'],
	totalRestoringForceEVPerAngstrom: ['恢复力大小之和', 'eV/Å', 'Sum of Restoring Force Magnitudes'],
	targetDisplacementAngstrom: ['目标位移', 'Å', 'Target Displacement'],
	maxPenetrationAngstrom: ['最大穿透', 'Å', 'Maximum Penetration'],
	wallGapAngstrom: ['对墙间距', 'Å', 'Wall Separation'],
	shrinkAngstrom: ['收缩量', 'Å', 'Radius Reduction'],
	centerX: ['中心 X', 'Å', 'Center X'],
	centerY: ['中心 Y', 'Å', 'Center Y'],
	centerZ: ['中心 Z', 'Å', 'Center Z'],
};
const rgLabels = {
	total: labels.radiusOfGyrationAngstrom, x: labels.radiusOfGyrationXAngstrom,
	y: labels.radiusOfGyrationYAngstrom, z: labels.radiusOfGyrationZAngstrom,
};
const restraintLabels = {
	actual: ['实际值', 'Value'], residual: ['偏差', 'Residual'], target: ['目标值', 'Target'],
};
const generatedObjectNames: Record<string, string> = {
	箭头: 'Load', 拉伸: 'Load', 拉伸组: 'Load Group', 平面墙: 'Plane Wall',
	墙: 'Wall', 球形边界: 'Spherical Boundary', 圆柱软壁: 'Cylindrical Wall', 柔性原子约束: 'Atomic Restraint',
	平面软边界: 'Soft Plane Boundary', 球形软边界: 'Soft Spherical Boundary', 圆柱软边界: 'Soft Cylindrical Boundary',
};
function plottedObjectName(name: string | undefined) {
	if (!name) return name;
	const [, stem, ordinal] = /^(\S+?)( \d+)?$/.exec(name) ?? [];
	return stem && Object.hasOwn(generatedObjectNames, stem) ? generatedObjectNames[stem] + (ordinal ?? '') : name;
}
const segmentRelativeFields = new Set([
	'displacementAngstrom', 'targetAngstrom', 'targetDisplacementAngstrom',
	'totalStretchAngstrom', 'travelAngstrom', 'shrinkAngstrom', 'workHartree', 'loadingStage',
]);

type TelemetryField = { owner?: string; field: string; flat?: string };

function useTelemetryCatalog(frames: readonly FingertipFrame[]) {
	const cache = useRef<{
		length: number;
		last?: FingertipFrame;
		keys: Map<string, TelemetryField>;
		entries?: [string, TelemetryField][];
	}>({ length: 0, keys: new Map() });
	return useMemo(() => {
		let current = cache.current;
		if (current.length > frames.length || (current.length && frames[current.length - 1] !== current.last)) {
			current = { length: 0, keys: new Map() };
			cache.current = current;
		}
		for (let i = current.length; i < frames.length; i++) {
			const frame = frames[i];
			for (const key of Object.keys(frame.measures ?? {})) {
				const parts = key.split(':');
				if (!current.keys.has(key))
					current.keys.set(key, { owner: parts.length > 2 ? parts[1] : undefined, field: parts.at(-1)!, flat: key });
			}
			for (const [owner, object] of Object.entries(frame.objects ?? {})) {
				const fields = Object.keys(object.metrics ?? {});
				if (object.radius !== undefined) fields.push('radiusAngstrom');
				if (object.position !== undefined) fields.push('positionAngstrom');
				if (object.center) fields.push('centerX', 'centerY', 'centerZ');
				for (const field of fields) {
					const key = 'object:' + owner + ':' + field;
					if (!current.keys.has(key)) current.keys.set(key, { owner, field });
				}
			}
		}
		current.length = frames.length;
		current.last = frames.at(-1);
		if (current.entries?.length !== current.keys.size) current.entries = [...current.keys.entries()];
		return current.entries;
	}, [frames]);
}
const types = { B: '距离', A: '键角', D: '二面角' };
const plottedCoordinateTypes = { B: 'Distance', A: 'Angle', D: 'Dihedral' };
const coordinateKey = (coordinate: MeasureCoordinate) => JSON.stringify([coordinate.type, coordinate.atomIds, coordinate.images ?? null]);

function responseX(operation: FingertipRun['operation'], frame: FingertipFrame) {
	if (operation === 'md') return (frame.timeFs ?? frame.abscissa) / 1000;
	return operation === 'finger' ? frame.index + 1 : frame.abscissa;
}

function coordinateName(run: FingertipRun, type: MeasureCoordinate['type'], ids: string[]) {
	return (
		types[type] + ' ' + ids.map((id) => run.request.structure.atoms.findIndex((atom) => atom.id === id) + 1).join('–')
	);
}

export const FingertipResponse = memo(function FingertipResponse({
	run,
	frame,
	large = run.frames.length > 120,
	live = false,
	onSeek,
	canvasFocus,
	requestSelection,
	dispatch,
}: ResultSelectionProps & {
	dispatch(command: FingertipAction): void;
	run: FingertipRun;
	frame?: FingertipFrame;
	large?: boolean;
	live?: boolean;
	onSeek(index: number): void;
}) {
	const structure = run.request.structure;
	const custom = run.measurements;
	const [scope, setScope] = useProjectState<AtomScope>('fingertip.rg-scope', { atomIds: [] }, run.id);
	const [chosen, setChosen] = useProjectState<string[]>('fingertip.response-series', [], run.id);
	const [unwrap, setUnwrap] = useProjectState('fingertip.unwrap-dihedral', true, run.id);
	const [editing, setEditing] = useState<'coordinate' | 'scope'>();
	const [type, setType] = useState<MeasureCoordinate['type']>('B');
	const displayed = useMemo(
		() => (editing && frame ? fingertipFrameStructure(run, frame) : structure),
		[editing, run.request, frame, structure]
	);
	const segmentInputs = useRef<ReadonlyMap<string, FingertipRequest>>(new Map());
	const segmentRequests = useMemo(() => {
		segmentInputs.current = fingertipPlotSegmentRequests(segmentInputs.current, run.segments);
		return segmentInputs.current;
	}, [run.segments]);
	const segmentOrdinals = useMemo(() => new Map([...segmentRequests.keys()].map((id, index) => [id, index + 1])),
		[segmentRequests]);
	const reader = useMemo(() => {
		try {
			return gyrationReader(structure, scope.atomIds.length ? scope : undefined);
		} catch {
			return () => null;
		}
	}, [structure, scope]);
	const referenceValues = useRef(new WeakMap<FingertipRequest, Map<string, number>>());
	const coordinateReaders = useMemo(() => new Map<string, Channel['read']>(), [structure]);
	const coordinateChannels = useMemo<Channel[]>(() => {
		const all = new Map<string, MeasureCoordinate>();
		for (const request of new Set([run.request, ...segmentRequests.values()])) {
			const cached = referenceValues.current.get(request);
			const byCoordinate = cached ?? new Map<string, number>();
			for (const coordinate of request.constraints) {
				if (coordinate.action !== 'freeze') continue;
				const id = coordinateKey(coordinate);
				all.set(id, coordinate);
				if (cached) continue;
				try {
					const value =
						coordinate.value ??
						builderCoordinateValue(request.structure, coordinate.type, coordinate.atomIds, coordinate.images);
					byCoordinate.set(id, value);
				} catch {
					/* Preserve measured samples when a freeze has no defined reference value. */
				}
			}
			referenceValues.current.set(request, byCoordinate);
		}
		const records: Coordinate[] = [
			...[...all].map(([id, c]) => ({
				...c,
				id: 'constraint-' + id,
				name: coordinateName(run, c.type, c.atomIds),
				reference: (f: FingertipFrame) => referenceValues.current.get(segmentRequests.get(f.segmentId ?? '') ?? run.request)?.get(id) ?? null,
			})),
			...(custom ?? []).map((c) => ({ ...c, name: c.label ?? coordinateName(run, c.type, c.atomIds) })),
		];
		const retained = new Set(records.map(coordinateKey));
		for (const key of coordinateReaders.keys()) {
			if (!retained.has(key)) coordinateReaders.delete(key);
		}
		return records.map((record) => {
			const key = coordinateKey(record);
			let read = coordinateReaders.get(key);
			if (!read) {
				try {
					read = coordinateReader(structure, record);
				} catch {
					read = () => null;
				}
				coordinateReaders.set(key, read);
			}
			const generated = coordinateName(run, record.type, record.atomIds);
			const plotQuantity = plottedCoordinateTypes[record.type];
			return {
				id: record.id,
				label: record.name,
				plotLabel: record.name === generated ? plotQuantity + generated.slice(types[record.type].length) : record.name,
				plotQuantity,
				unit: record.type === 'B' ? 'Å' : '°',
				read,
				torsion: record.type === 'D',
				reference: record.reference,
			};
		});
	}, [structure, custom, run.request, segmentRequests, coordinateReaders]);
	const telemetry = useTelemetryCatalog(run.frames);
	const rgChannels = useMemo<Channel[]>(() => Object.entries(rgLabels).map(([key, [name, unit, plotQuantity]]) => ({
		id: 'rg-' + key,
		label: (scope.atomIds.length ? '选区 · ' : '') + name,
		plotLabel: (scope.atomIds.length ? 'Selected Atoms · ' : '') + plotQuantity,
		plotQuantity,
		unit,
		read: (f) => reader(f)?.[key as keyof Gyration] ?? null,
	})), [scope, reader]);
	const telemetryChannels = useMemo<Channel[]>(() => {
		const channels: Channel[] = [];
		const card = run.request.card;
		const objects = new Map<string, { name: string; color?: string }>();
		card?.loads.forEach((load, i) =>
			objects.set(load.id, { name: load.name ?? '拉伸 ' + (i + 1), color: fingertipObjectColor(load.id, load.color) })
		);
		card?.walls.forEach((wall, i) =>
			objects.set(wall.id, {
				name: wall.name ?? (wall.shape === 'sphere' ? '球形边界 ' : '墙 ') + (i + 1),
				color: fingertipObjectColor(wall.id, wall.color),
			})
		);
		card?.groups.forEach((group) => objects.set(group.id, { name: group.name }));
		card?.springs?.forEach((spring) =>
			objects.set(spring.id, { name: spring.name, color: fingertipObjectColor(spring.id, spring.color) })
		);
		const keys = new Set(telemetry.map(([key]) => key));
		for (const [key, { owner, field, flat }] of telemetry) {
			const parts = key.split(':');
			if (flat && parts.length === 3 && keys.has('object:' + owner + ':' + field)) continue;
			if (!owner && field.startsWith('radiusOfGyration')) continue;
			const restraint = card?.restraints?.find((row) => row.id === owner);
			const restraintLabel = Object.hasOwn(restraintLabels, field) ? restraintLabels[field as keyof typeof restraintLabels] : undefined;
			const spec: QuantityLabel | undefined = Object.hasOwn(labels, field) ? labels[field] : (restraint && restraintLabel
				? [restraintLabel[0], restraint.type === 'B' ? 'Å' : '°', restraintLabel[1]] : undefined);
			if (!spec) continue;
			const [quantityLabel, unit, plotQuantity] = spec;
			const obj = owner ? objects.get(owner) : undefined;
			const peer = parts[2] === 'paired' ? objects.get(parts[3]) : undefined;
			const segmentRelative = segmentRelativeFields.has(field);
			const name = obj?.name ?? restraint?.label;
			const label = [name, peer?.name, quantityLabel, segmentRelative ? '自本段起点' : undefined].filter(Boolean).join(' · ');
			const plotLabel = [plottedObjectName(name), plottedObjectName(peer?.name), plotQuantity,
				segmentRelative ? 'from Segment Start' : undefined].filter(Boolean).join(' · ');
			channels.push({
				id: key,
				label,
				plotLabel,
				plotQuantity,
				unit,
				owner,
				color: obj?.color,
				segmentRelative,
				read: (f) => {
					if (flat) return f.measures?.[flat] ?? null;
					const data = owner ? f.objects?.[owner] : undefined;
					if (!data) return null;
					if (field === 'positionAngstrom' && data.position !== undefined) return data.position;
					if (field === 'radiusAngstrom' && data.radius !== undefined) return data.radius;
					if (/^center[XYZ]$/.test(field)) return data.center?.['XYZ'.indexOf(field.slice(-1))] ?? null;
					return data.metrics?.[field] ?? null;
				},
			});
		}
		return channels;
	}, [telemetry, run.request.card]);
	const catalog = useMemo(() => [...rgChannels, ...telemetryChannels, ...coordinateChannels],
		[rgChannels, telemetryChannels, coordinateChannels]);
	const preferred = useMemo(() => {
		let id = canvasFocus?.id;
		if (canvasFocus?.kind === 'group') id = run.request.card?.loads.find((load) => load.group === id)?.id;
		const available = catalog.filter((item) => item.owner === id && id);
		const priority = [
			'constraintDrivingForceEVPerAngstrom',
			'displacementAngstrom',
			'radiusAngstrom',
			'gapAngstrom',
			'travelAngstrom',
			'forceEVPerAngstrom',
		];
		for (const suffix of priority) {
			const found = available.find((c) => c.id.endsWith(':' + suffix));
			if (found) return found.id;
		}
		return available[0]?.id;
	}, [canvasFocus?.id, canvasFocus?.kind, run.request.card, catalog]);
	useEffect(() => {
		if (!preferred) return;
		const owner = catalog.find((c) => c.id === preferred)?.owner;
		const sphere = run.request.card?.walls.find((w) => w.id === owner && w.shape === 'sphere');
		const companions = sphere
			? catalog.filter((c) => c.owner === owner && c.id.endsWith(':farthestDistanceAngstrom')).map((c) => c.id)
			: [];
		setChosen(sphere ? [preferred, ...companions, 'rg-total'] : [preferred]);
	}, [preferred, canvasFocus?.serial]);
	const primary = catalog.find((c) => c.id === chosen[0]) ?? catalog[0];
	const enabled = useMemo(() => [
		primary,
		...catalog.filter((c) => c !== primary && c.unit === primary.unit && chosen.includes(c.id)),
	], [primary, catalog, chosen]);
	const [overlay, setOverlay] = useState(false);
	const [view, setView] = useState<ScientificPlotViewport | null>(null);
	const appearanceKey = 'fingertip-response:' + run.id;
	const figure = usePlotFigure(appearanceKey);
	const continuousProjectors = useMemo(() => new Map<Channel['read'], ReturnType<typeof createFingertipPointProjection>>(),
		[run.operation, unwrap]);
	const decorateSegment = useMemo(() => (f: FingertipFrame) => {
		const id = f.segmentId ?? run.request.runId;
		return { segment: id, label: `Frame ${f.index + 1} · Segment ${segmentOrdinals.get(id) ?? 1}` };
	}, [run.request.runId, segmentOrdinals]);
	const projectors = useMemo(() => {
		const retained = new Set(enabled.filter(channel => !channel.segmentRelative).map(channel => channel.read));
		for (const read of continuousProjectors.keys()) {
			if (!retained.has(read)) continuousProjectors.delete(read);
		}
		const point = (f: FingertipFrame, y: number | null) => (
			{ x: responseX(run.operation, f), y, index: f.index, readoutId: f.index + 1 }
		);
		return enabled.map((channel, index) => {
			const { read, torsion, segmentRelative, reference } = channel;
			let actual = segmentRelative ? undefined : continuousProjectors.get(read);
			if (!actual) {
				actual = createFingertipPointProjection((f, previous) => {
					const value = read(f);
					const y = torsion && unwrap && value !== null ? unwrapDegrees(value, previous?.y ?? null) : value;
					return segmentRelative ? { ...point(f, y), ...decorateSegment(f) } : point(f, y);
				});
				if (!segmentRelative) continuousProjectors.set(read, actual);
			}
			return {
				actual,
				reference: reference && createFingertipPointProjection(f => ({ ...point(f, reference(f)), ...decorateSegment(f) })),
				line: { id: channel.id, label: channel.plotLabel, color: channel.color, dashed: index % 2 === 1 },
			};
		});
	}, [enabled, run.operation, decorateSegment, unwrap, continuousProjectors]);
	const project = useCallback((frames: readonly FingertipFrame[]) => projectors.flatMap(({ actual, reference, line }) => {
		const points = actual(frames);
		const lines: FingertipPlotLine[] = [{ ...line, points, showPoints: !large }];
		const targets = reference?.(frames);
		if (targets?.hasValues())
			lines.push({ id: line.id + '-target', label: line.label + ' · Target', dashed: true, points: targets });
		return lines;
	}), [projectors, large]);
	const plotFrames = useFingertipPlotFrames(run.frames, live);
	const data = useMemo(() => project(plotFrames), [project, plotFrames]);
	const manualX = figure.figure.coordinates?.[primary.id]?.x?.bounds;
	const visibleX = view?.x ?? manualX;
	const left = visibleX?.[0], right = visibleX?.[1];
	const xWindow = useMemo(() => left === undefined || right === undefined ? undefined : [left, right] as const, [left, right]);
	const xDomain = useMemo<[number, number] | undefined>(() => {
		const first = data[0]?.points.at(0)?.x, last = data[0]?.points.at(-1)?.x;
		if (first !== undefined && last !== undefined && first < last) return [first, last];
	}, [data]);
	const [width, setWidth] = useState(320);
	const series = useMemo<ScientificPlotSeries[]>(() => data.map(line => ({
		...line, points: sampleFingertipEnergy(line.points, width, xWindow),
	})), [data, width, xWindow]);
	const trajectorySource = useMemo(() => fingertipTrajectoryPlotSource(data, large), [data, large]);
	const selectedPoint = !frame ? null : data[0]?.points.byFrame(frame.index)
		?? projectors[0]?.actual(run.frames).byFrame(frame.index) ?? null;
	const resolvePointAtX = useCallback((x: number, visible: readonly string[], window?: readonly [number, number]) =>
		nearestFingertipPlotPoint(data, x, visible, window), [data]);
	const xUnit = run.operation === 'md' ? 'ps' : run.operation === 'finger' ? '帧' : '步';
	const plotYUnit = primary.unit === '个' ? undefined : primary.unit;
	const exportText = useMemo(() => {
		const channels = new Map(enabled.map(channel => [channel.id, channel.read]));
		const labels = new Map(enabled.flatMap(channel => [[channel.id, channel.label], [channel.id + '-target', channel.label + ' · 目标']]));
		return { fileName: 'Ester-Studio-fingertip-response.txt',
			text: () => {
				const lines = project(run.frames).map(line => ({ ...line, label: labels.get(line.id) ?? line.label }));
				return fingertipResponseText(run.frames, lines, xUnit, primary.unit, (id, frame) => channels.get(id)?.(frame));
			} };
	}, [enabled, run.frames, project, xUnit, primary.unit]);
	useEffect(() => {
		setView(null);
	}, [primary.id]);
	const position = frame ? framePosition(run.frames, frame.index) : -1;
	const metric = position >= 0 ? data[0]?.points.at(position)?.y ?? null : null;
	function add(ids: string[], images?: Vector3[]) {
		if (!ids.length) return;
		const id = crypto.randomUUID();
		dispatch({
			type: 'set-measurements',
			runId: run.id,
			measurements: [...(custom ?? []), { id, type, atomIds: ids, images, label: coordinateName(run, type, ids) }],
		});
		setChosen([id]);
		setEditing(undefined);
	}
	return (
		<InputSettingsCard title="轨迹响应" stack>
			<InputSettingsRow>
				<InputSettingsField label="观察量" controlWidth="select">
					<select aria-label="观察量" value={primary.id} onChange={(e) => setChosen([e.target.value])}>
						{catalog.map((c) => (
							<option key={c.id} value={c.id}>
								{c.label}
							</option>
						))}
					</select>
				</InputSettingsField>
			</InputSettingsRow>
			<InputSettingsRow variant="actions">
				<button
					type="button"
					className="shared-input-action opus-param-add"
					data-input-action="true"
					data-input-variant="surface"
					aria-pressed={editing === 'coordinate'}
					onClick={() => setEditing(editing === 'coordinate' ? undefined : 'coordinate')}
				>
					<span>添加内坐标</span>
				</button>
				<button
					type="button"
					className="shared-input-action"
					data-input-action="true"
					data-input-variant="surface"
					aria-pressed={editing === 'scope'}
					onClick={() => setEditing(editing === 'scope' ? undefined : 'scope')}
				>
					<span>Rg 选区</span>
				</button>
				<button
					type="button"
					className="shared-input-action"
					data-input-action="true"
					data-input-variant="surface"
					aria-pressed={overlay}
					onClick={() => setOverlay(!overlay)}
				>
					<span>叠加曲线</span>
				</button>
				{custom?.some((c) => c.id === primary.id) && (
					<InputSettingsAction
						variant="surface"
						ariaLabel="移除观测"
						onClick={() => {
							dispatch({
								type: 'set-measurements',
								runId: run.id,
								measurements: custom.filter((c) => c.id !== primary.id),
							});
							setChosen([]);
						}}
					>
						移除观测
					</InputSettingsAction>
				)}
			</InputSettingsRow>
			{editing === 'coordinate' && (
				<>
					<InputSettingsField label="内坐标类型">
						<select value={type} onChange={(e) => setType(e.target.value as typeof type)}>
							{Object.entries(types).map(([key, name]) => (
								<option key={key} value={key}>
									{name}
								</option>
							))}
						</select>
					</InputSettingsField>
					<AtomField
						key={type}
						label="观测原子"
						field="trajectory-observation"
						owner={run.id}
						structure={displayed}
						kind={type}
						atomIds={[]}
						onRequestSelection={requestSelection}
						onChange={add}
					/>
				</>
			)}
			{editing === 'scope' && (
				<AtomField
					label="Rg 作用原子"
					field="rg-atoms"
					owner={run.id}
					structure={displayed}
					atomIds={scope.atomIds}
					images={scope.images}
					onRequestSelection={requestSelection}
					onChange={(atomIds, images) => {
						setScope({ atomIds, images });
						setChosen(['rg-total']);
					}}
				/>
			)}
			{overlay && (
				<InputSettingsRow>
					{catalog
						.filter((c) => c.unit === primary.unit && c !== primary)
						.map((c) => (
							<label key={c.id} className="shared-input-checkbox">
								<input
									type="checkbox"
									checked={chosen.includes(c.id)}
									onChange={(e) =>
										setChosen(
											e.target.checked
												? [...new Set([primary.id, ...chosen, c.id])]
												: chosen.filter((id) => id !== c.id)
										)
									}
								/>
								<span>{c.label}</span>
							</label>
						))}
				</InputSettingsRow>
			)}
			{enabled.some((c) => c.torsion) && (
				<label className="shared-input-checkbox">
					<input type="checkbox" checked={unwrap} onChange={(e) => setUnwrap(e.target.checked)} />
					<span>连续二面角</span>
				</label>
			)}
			<dl className="fingertip-frame-values">
				<div>
					<dt>{primary.label}</dt>
					<dd>{metric === null ? '—' : metric.toFixed(4) + ' ' + primary.unit}</dd>
				</div>
			</dl>
		<ScientificPlot
				title={primary.plotLabel}
				ariaLabel="形变响应曲线"
				xLabel={run.operation === 'md' ? 'Time / ps' : run.operation === 'finger' ? 'Frame' : 'Step'}
				yLabel={plotYUnit ? primary.plotQuantity + ' / ' + plotYUnit : primary.plotQuantity}
				series={series}
				selectedIndex={frame?.index}
				onSelectIndex={onSeek}
				resolvePointAtX={resolvePointAtX}
			trajectorySource={trajectorySource}
			selectedPoint={selectedPoint}
			onDataWidthChange={setWidth}
				responsive
				height={215}
				resetKey={primary.id}
				axisContext={primary.id}
				xDomain={xDomain}
				viewport={view}
				onViewportChange={setView}
				appearanceKey={appearanceKey}
				figureRecord={figure}
				exportFileName="Ester-Studio-fingertip-response"
				exportText={exportText}
				pointReadout={{ kind: 'Frame', xUnit: run.operation === 'md' ? 'ps' : undefined, yUnit: plotYUnit }}
		/>
		</InputSettingsCard>
	);
});
