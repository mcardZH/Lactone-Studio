"use strict";
const { isDeepStrictEqual } = require('node:util');
const { iterateRecords } = require("./operation-guards.cjs");
const terminal = (state) => ["succeeded", "failed", "cancelled"].includes(state);
function activePreparation(store, runId, index, run = store.read("run", runId)) {
	const actual = run?.resultPreparationState;
	if (run?.executionIdentity.endReceipt?.payload?.notStarted === true && !actual?.launchReceipt)
		return false;
	if (actual && ["running", "unknown", "stop-requested"].includes(actual.state)) return true;
	if (actual && ["ended", "not-started"].includes(actual.state)) return false;
	return (index || operationIndex(store)).preparation.has(runId);
}
function taskStopControl(store, run, { queuedStops = [], operations } = {}) {
	if (!run) return { canRequest: false, pending: false, targets: [], reason: "任务运行记录缺失" };
	const targets = [];
	if (run.state.executionState !== "ended") targets.push("execution");
	if (activePreparation(store, run.runId, operations, run)) targets.push("result-preparation");
	const pending =
		run.state.executionState === "stop-requested" ||
		run.resultPreparationState?.state === "stop-requested" ||
		(operations || operationIndex(store)).stop.has(run.runId) ||
		queuedStops.some(
			(item) =>
				item.queueState !== "completed" &&
				item.taskId === run.taskId &&
				item.runId === run.runId &&
				item.inputSnapshotId === run.inputSnapshotId &&
				item.submissionIntentId === run.executionIdentity.submissionIntentId &&
				isDeepStrictEqual(item.workLocation, run.executionIdentity.workLocation)
		);
	return {
		canRequest: targets.length > 0 && !pending,
		pending,
		targets,
		...(pending
			? { reason: "停止请求已登记，正在核实实际结束" }
			: !targets.length
				? { reason: "运行与结果准备均已结束" }
				: {})
	};
}
const operationIndexes = new WeakMap();
function operationIndex(store) {
	const revision = store.operationRevision?.();
	const cached = operationIndexes.get(store);
	if (revision !== undefined && cached?.revision === revision) return cached;
	const archive = new Map(), preparation = new Set(), stop = new Set(), visible = [];
	for (const operation of iterateRecords(store, "operation")) {
		const isTerminal = terminal(operation.operationState);
		if (!isTerminal || operation.type.startsWith("batch-")) {
			if (visible.length === 100) visible.shift();
			visible.push({
				operationId: operation.operationId, type: operation.type,
				phase: operation.phase, state: operation.operationState
			});
		}
		if (operation.type === "archive") {
			const runId = operation.authorizationScope?.manifest?.runId;
			if (runId) archive.set(runId, operation.operationState);
		} else if (!isTerminal) {
			const targetSet = operation.type === "request-stop" ? stop :
				operation.type === "result-preparation" && operation.authorizationScope?.configured !== false ? preparation : null;
			if (targetSet) for (const target of operation.targets)
				if (target.kind === "run") targetSet.add(target.id);
		}
	}
	const index = { revision, visible, archive, preparation, stop };
	if (revision !== undefined) operationIndexes.set(store, index);
	return index;
}
module.exports = { activePreparation, taskStopControl, operationIndex };
