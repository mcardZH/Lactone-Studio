import { createContext } from 'react';
import { FingertipController, type FingertipControllerDependencies } from '../../../modeling/fingertip/controller';
import { fingertipRunLive, type FingertipState } from '../../../modeling/fingertip/contracts';
import { createFingertipNativePort, type FingertipNativeBridge } from '../../../modeling/fingertip/native-port';
import { abortableResultRead } from '../../../results/trajectory-text-reader';

import { FingertipFramePresentation } from './frame-presentation';

type RestoreReader = (id: string, initial: FingertipState, signal: AbortSignal) =>
  Promise<{ state?: FingertipState; issues: readonly { message: string }[] }>;
interface RestoreRead {
  abort: AbortController;
  consumers: number;
  promise: Promise<void>;
}
interface Entry {
  epoch: string;
  controller: FingertipController;
  port: FingertipNativeBridge | null;
  nativeRecipe?: string;
  nativeRetirement: number;
  saved: boolean;
  modifiedSinceCapture: boolean;
  changeGeneration: number;
  presentation: FingertipFramePresentation;
  warmed: boolean;
  restoring?: RestoreRead;
  closing?: Promise<void>;
}

/** One owner per ES project. Mounted and background document views use the same controller. */
export class FingertipWorkspaceOwner {
  private documents = new Map<string, Entry>();
  private listeners = new Set<() => void>();
  private reader?: RestoreReader;
  private restoredDocumentIds?: ReadonlySet<string>;
  private pendingCaptures = new WeakMap<FingertipState, { entry: Entry; changeGeneration: number }>();
  private generation = 0;
  version = 0;
  constructor(private readonly native: () => FingertipNativeBridge | null = createFingertipNativePort) {}
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getVersion = () => this.version;
  private changed(entry: Entry, kind?: 'frames') {
    entry.saved = true;
    entry.changeGeneration++;
    if (kind === 'frames' && entry.modifiedSinceCapture) return;
    entry.modifiedSinceCapture = true;
    this.version++;
    for (const listener of this.listeners) listener();
  }
  private retireNative(id: string, entry: Entry): Promise<void> {
    try {
      return entry.port?.retireFingertip?.({ documentId: id }) ?? Promise.resolve();
    } catch (cause) {
      return Promise.reject(cause);
    }
  }
  private retireCurrentMode(id: string, entry: Entry) {
    if (this.documents.get(id) !== entry || entry.closing) return;
    const retirement = ++entry.nativeRetirement;
    const enabled = entry.controller.getState().fingerEnabled;
    void this.retireNative(id, entry).catch(cause => {
      if (this.documents.get(id) === entry && !entry.closing && entry.nativeRetirement === retirement &&
          entry.controller.getState().fingerEnabled === enabled) entry.controller.report(cause);
    });
  }
  syncNativeRecipe(id: string, epoch: string, recipeKey: string) {
    const entry = this.documents.get(id);
    if (entry?.epoch !== epoch || entry.closing || entry.nativeRecipe === recipeKey) return;
    const previous = entry.nativeRecipe;
    entry.nativeRecipe = recipeKey;
    if (previous !== undefined) this.retireCurrentMode(id, entry);
  }
  attach(id: string, epoch: string, deps: FingertipControllerDependencies) {
    const existing = this.documents.get(id);
    if (existing?.epoch === epoch) {
      existing.controller.bind({ ...deps, prepareFrame: existing.presentation.prepare.bind(existing.presentation),
        retireFingerMode: () => this.retireCurrentMode(id, existing) });
      return existing.controller;
    }
    if (existing) {
      // An older epoch keeps its native lease through a real stop. Its late callbacks
      // cannot update the new epoch or dirty the new project.
      void this.retireNative(id, existing).catch(cause => existing.controller.report(cause));
      this.documents.delete(id);
      this.cancelRestore(existing);
      void existing.presentation.dispose().catch(cause => existing.controller.report(cause));
      void existing.controller.dispose().catch(cause => existing.controller.report(cause));
    }
    const presentation = new FingertipFramePresentation();
    const port = this.native();
    const controller = new FingertipController(id, { ...deps, prepareFrame: presentation.prepare.bind(presentation),
      retireFingerMode: () => this.retireCurrentMode(id, entry) }, port, kind => {
      if (this.documents.get(id) === entry) this.changed(entry, kind);
    });
    const warmed = !this.needsRestore(id);
    const entry: Entry = { epoch, controller, port, nativeRetirement: 0, presentation,
      saved: false, modifiedSinceCapture: false, changeGeneration: 0, warmed };
    controller.setHydrating(!warmed);
    this.documents.set(id, entry);
    controller.subscribe(() => presentation.retainRuns(controller.getState().runs));
    return controller;
  }
  controllerFor(id: string, epoch?: string) {
    const entry = this.documents.get(id);
    return entry && (epoch === undefined || entry.epoch === epoch) ? entry.controller : undefined;
  }
  presentationFor(id: string, epoch: string) {
    const entry = this.documents.get(id);
    return entry?.epoch === epoch ? entry.presentation : undefined;
  }
  seed(id: string, epoch: string, deps: FingertipControllerDependencies, state: FingertipState) {
    const controller = this.attach(id, epoch, deps), entry = this.documents.get(id)!;
    if (!entry.warmed || entry.closing) throw Error('请先恢复此模型的指尖建模数据。');
    controller.hydrate(state);
    this.changed(entry);
    return controller;
  }
  private needsRestore(id: string) {
    return Boolean(this.reader && (this.restoredDocumentIds?.has(id) ?? true));
  }
  setRestoreReader(reader?: RestoreReader, restoredDocumentIds?: ReadonlySet<string>) {
    this.generation++;
    this.reader = reader;
    this.restoredDocumentIds = restoredDocumentIds && new Set(restoredDocumentIds);
    for (const [id, entry] of this.documents) {
      entry.warmed = !this.needsRestore(id);
      this.cancelRestore(entry);
      entry.controller.setHydrating(!entry.warmed || Boolean(entry.closing));
    }
  }
  private cancelRestore(entry: Entry) {
    const reading = entry.restoring;
    entry.restoring = undefined;
    reading?.abort.abort();
  }
  warm(id: string, epoch?: string, signal?: AbortSignal): Promise<void> {
    const entry = this.documents.get(id), reader = this.reader;
    if (!entry || epoch !== undefined && entry.epoch !== epoch || entry.closing || entry.warmed || !reader || signal?.aborted)
      return Promise.resolve();
    const reading = entry.restoring ?? this.startRestore(id, entry, reader);
    reading.consumers++;
    return abortableResultRead(reading.promise, signal).finally(() => {
      if (--reading.consumers === 0 && entry.restoring === reading) this.cancelRestore(entry);
    });
  }
  private startRestore(id: string, entry: Entry, reader: RestoreReader): RestoreRead {
    const generation = this.generation;
    const abort = new AbortController();
    const current = () => this.generation === generation && this.documents.get(id) === entry && entry.restoring === reading;
    const promise = Promise.resolve().then(() => {
      abort.signal.throwIfAborted();
      return reader(id, entry.controller.getState(), abort.signal);
    }).then(restored => {
      if (!current() || entry.closing) return;
      if (!restored.state && (this.restoredDocumentIds?.has(id) || restored.issues.length))
        throw Error(restored.issues.map(issue => issue.message).join(' ') || '尚未恢复此模型的指尖建模数据，请重试。');
      if (restored.state) {
        const issue = restored.issues.map(row => row.message).join(' ');
        entry.controller.hydrate(issue ? { ...restored.state, issue } : restored.state);
      }
      // Until the first real edit, the source index also preserves the unvisited
      // and partially damaged assets without writing back default settings.
      entry.warmed = true;
    }).catch(cause => {
      if (current() && !entry.closing) throw cause;
    }).finally(() => {
      if (current()) {
        entry.restoring = undefined;
        entry.controller.setHydrating(!entry.warmed || Boolean(entry.closing));
      }
    });
    const reading = { abort, consumers: 0, promise };
    entry.restoring = reading;
    return reading;
  }
  async readyController(id: string, epoch: string) {
    const entry = this.documents.get(id), generation = this.generation;
    if (entry?.epoch !== epoch || entry.closing) return;
    await this.warm(id, epoch);
    if (this.generation === generation && this.documents.get(id) === entry && entry.warmed && !entry.closing)
      return entry.controller;
  }
  states(): ReadonlyMap<string, FingertipState> {
    return new Map([...this.documents].filter(([, e]) => e.saved).map(([id, e]) => [id, e.controller.getState()]));
  }
  hasUncapturedChanges(id: string) {
    return this.documents.get(id)?.modifiedSinceCapture === true;
  }
  captureStates({ markCaptured = true }: { markCaptured?: boolean } = {}): ReadonlyMap<string, FingertipState> {
    const states = new Map<string, FingertipState>();
    for (const [id, entry] of this.documents) if (entry.saved) {
      const state = entry.controller.captureState();
      states.set(id, state);
      if (markCaptured) entry.modifiedSinceCapture = false;
      else this.pendingCaptures.set(state, { entry, changeGeneration: entry.changeGeneration });
    }
    return states;
  }
  markCapturedStates(states: ReadonlyMap<string, FingertipState>) {
    for (const [id, state] of states) {
      const entry = this.documents.get(id), captured = this.pendingCaptures.get(state);
      if (entry && captured?.entry === entry && captured.changeGeneration === entry.changeGeneration)
        entry.modifiedSinceCapture = false;
    }
  }
  hasLive(id?: string) {
    const entries = id === undefined ? [...this.documents.values()] : [this.documents.get(id)];
    return entries.some(e => e?.controller.getState().runs.some(fingertipRunLive));
  }
  async stop(id?: string) {
    const entries = id === undefined ? [...this.documents.values()] : [this.documents.get(id)];
    await Promise.all(entries.map(entry => entry?.controller.stop()));
  }
  async close(id: string) {
    const entry = this.documents.get(id);
    if (!entry) return;
    if (!entry.closing) {
      entry.controller.setHydrating(true);
      this.cancelRestore(entry);
      const retirement = this.retireNative(id, entry);
      entry.closing = Promise.allSettled([retirement, Promise.resolve().then(() => entry.controller.stop())]).then(async results => {
        const failure = results.find(result => result.status === 'rejected');
        if (failure) throw failure.reason;
        await entry.controller.dispose();
        await entry.presentation.dispose();
        if (this.documents.get(id) === entry) this.documents.delete(id);
      }).finally(() => {
        entry.closing = undefined;
        if (this.documents.get(id) === entry) entry.controller.setHydrating(!entry.warmed);
      });
    }
    return entry.closing;
  }
  async reset() {
    this.generation++; this.reader = undefined; this.restoredDocumentIds = undefined;
    await Promise.all([...this.documents.keys()].map(id => this.close(id)));
  }
}
export const FingertipWorkspaceContext = createContext<FingertipWorkspaceOwner | null>(null);
