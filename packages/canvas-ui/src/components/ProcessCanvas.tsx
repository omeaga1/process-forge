import React, { useState, useCallback, useEffect, useLayoutEffect, useRef, useMemo } from 'react';
import {
  ReactFlow,
  Background,
  Controls,
  applyNodeChanges,
  applyEdgeChanges,
  type Node,
  type Edge,
  type OnNodesChange,
  type OnEdgesChange,
  type OnConnect,
  type Connection,
  type IsValidConnection,
  type ReactFlowInstance
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { Rows3, Layers, Play, Pause, RotateCcw, RotateCw, FlipHorizontal2, Maximize2, Route, AlertTriangle, Plus, Undo2, Redo2, Trash2, Copy, SquarePen, Pencil, Search } from 'lucide-react';

import {
  validateProcessGraph,
  edgePhase,
  defaultStreamFor,
  defaultFluidFor,
  addStreamToGraph,
  spliceUnit,
  effectivePortKind,
  portsFit,
  PAINT_CANNING_LINE,
  STANDARD_EQUIPMENT_CATALOG,
  createStandardUnitOp,
  flipLayout,
  resolvedLayout,
  rotateLayout,
  scaleLayout,
  placeNextTo,
  terminalRole,
  graphFingerprint,
  type NodeLayout,
  type ProcessGraph,
  type ProcessNode,
  type ProcessEdge
} from '@process-forge/protocol';
import { SimulationEngine, solveSteadyState, streamStates, type SimulationResult, type NodeTelemetrySnapshot, type SteadyResult } from '@process-forge/simulation-core';
import { StatusBar } from './StatusBar.js';
import { flowsheetStatus } from '../model/flowsheetStatus.js';
import { cardsFromRun, cardsFromSteady, pipeFigure } from '../model/streamCards.js';
import { copyPng, imageFileName, renderFlowsheetPng, saveBlob } from '../model/exportImage.js';
import { RUN_LENGTHS, defaultRunMinutes, playbackStep } from '../model/runLength.js';
import type { RunView } from './dock/RunDigest.js';
import type { RunSide } from '@process-forge/tools';
import { Button, PointMenu, Tooltip } from '../ui/index.js';

import { IndustrialNode } from './nodes/IndustrialNode.js';
import { TerminalNode } from './nodes/TerminalNode.js';
import { AnimatedStreamEdge, PipeConnectionLine } from './edges/AnimatedStreamEdge.js';
import { unitTag } from '../model/unitTag.js';
import { CommandPalette, type PaletteCommand } from './CommandPalette.js';
import { MasterOrchestratorDock } from './dock/MasterOrchestratorDock.js';
import { UnitOpPopOutStudio } from './studio/UnitOpPopOutStudio.js';
import { CommunityUnitOpLibraryModal } from './marketplace/CommunityUnitOpLibraryModal.js';
import { PublishUnitOpDialog, type PublishSuggestion } from './marketplace/PublishUnitOpDialog.js';
import type { AgentHost } from '../ai/agent/agentTools.js';
import { EquipmentPaletteModal } from './palette/EquipmentPaletteModal.js';
import { StreamTable } from './StreamTable.js';
import { MobileFieldView } from './mobile/MobileFieldView.js';
import { useMobileViewport } from '../hooks/useMobileViewport.js';
import { useTheme } from '../hooks/useTheme.js';
import { useAssistantRoute } from '../ai/assistantRoute.js';
import type { CanvasNodeData, CanvasEdgeData, PlantTelemetryState, StreamCard } from '../types.js';
import { canvasSparkle, draftingRadius, tint } from '@process-forge/theme';

/** Feeds and outlets are arrows; everything else is its equipment drawing. */
const nodeTypeOf = (n: ProcessNode) => (n.kind === 'TERMINAL' ? 'terminalNode' : 'industrialNode');

const nodeTypes = {
  terminalNode: TerminalNode,
  industrialNode: IndustrialNode
};

const edgeTypes = {
  animatedStreamEdge: AnimatedStreamEdge
};

/** A pipe's phase, when the units at its ends state one. */
const phaseOfEdge = (nodes: ProcessGraph['nodes'], e: ProcessGraph['edges'][number]): { phase?: CanvasEdgeData['phase'] } => {
  const phase = edgePhase(nodes, e);
  return phase ? { phase } : {};
};

export interface ProcessCanvasProps {
  initialViewMode?: 'field' | 'canvas' | 'auto';
  onViewModeChange?: (mode: 'field' | 'canvas') => void;
  graph?: ProcessGraph;
  onGraphChange?: (updatedGraph: ProcessGraph) => void;
  /**
   * Opens the Unit Op Creator: design a unit operation that does not exist
   * yet. This is the product's main path, so it leads the toolbar and the
   * empty canvas; the stock list is the secondary option.
   */
  onDesignUnitOp?: () => void;
  /** Opens the app's "What's new" (the desktop app's release notes). */
  onShowWhatsNew?: () => void;
  isDockCollapsed?: boolean;
  onToggleDockCollapse?: () => void;
  /**
   * Identifies the open project. When it changes, undo history starts over,
   * so undo never reaches back into a different project.
   */
  historyKey?: string;
}

/** Undo steps kept. */
const HISTORY_LIMIT = 100;
/** Edits to the same thing this close together are one undo step (typing, sliders). */
const COALESCE_MS = 1000;

function isTypingTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName?.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable;
}

/** What actually feeds a unit and what it feeds, read from the flowsheet. */
function neighbourContext(graph: ProcessGraph, nodeId: string): { upstreamContext?: string; downstreamContext?: string } {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const describe = (ids: string[]) => ids.map((id) => byId.get(id)?.name ?? id).join(', ');
  const up = graph.edges.filter((e) => e.targetNodeId === nodeId).map((e) => e.sourceNodeId);
  const down = graph.edges.filter((e) => e.sourceNodeId === nodeId).map((e) => e.targetNodeId);
  return {
    ...(up.length ? { upstreamContext: describe(up) } : {}),
    ...(down.length ? { downstreamContext: describe(down) } : {})
  };
}

/** The liquid part of a unit's telemetry, for its node on the canvas. */
function liquidOf(t: NodeTelemetrySnapshot | undefined): Partial<CanvasNodeData> {
  if (!t || t.levelGallons === undefined)
    return { levelFraction: undefined, levelGallons: undefined, flowGpm: undefined, levelKg: undefined, kgPerHour: undefined, phase: undefined, phaseName: undefined, temperatureC: undefined };
  return {
    levelFraction: t.levelFraction,
    levelGallons: t.levelGallons,
    flowGpm: t.flowGpm,
    levelKg: t.levelKg,
    kgPerHour: t.kgPerHour,
    phase: t.phase,
    phaseName: t.phaseName,
    temperatureC: t.temperatureC
  };
}

/** What a pipe carries now: gallons a minute for liquid, units a minute otherwise. */
function flowOut(t: NodeTelemetrySnapshot | undefined): number {
  if (!t) return 0;
  return t.flowGpm ?? t.instantaneousRatePerMin;
}

/** A pipe's live state, from the unit it leaves, as the engine recorded it. */
function pipeState(
  t: NodeTelemetrySnapshot | undefined,
  edge?: { sourcePortId: string; phase?: CanvasEdgeData['phase'] }
): Pick<CanvasEdgeData, 'isBackpressureBlocked' | 'activeFlowRate' | 'temperatureC' | 'liveText'> {
  const base = {
    isBackpressureBlocked: t?.state === 'BLOCKED',
    activeFlowRate: flowOut(t),
    ...(t?.temperatureC !== undefined ? { temperatureC: t.temperatureC } : {})
  };
  // A liquid pipe from a unit that reports per port (an exchanger's hot and cold sides) takes its own port's temperature.
  const own = edge ? t?.portFlows?.[edge.sourcePortId] : undefined;
  // A gas or solids pipe is stated in its own units: what its port sends, else the unit's mass flow.
  if (!t || (edge?.phase !== 'GAS' && edge?.phase !== 'SOLID'))
    return {
      ...base,
      // Its own port's flow when the unit reports ports (a condenser's condensate is not its cooling water).
      ...(own ? { temperatureC: own.temperatureC, activeFlowRate: own.gpm ?? 0 } : t?.portFlows && edge ? { activeFlowRate: 0 } : {}),
      liveText: undefined
    };
  const port = t.portFlows?.[edge.sourcePortId];
  // A unit that reports per port: that port's flow, which is zero while it sends nothing.
  const kgPerHour = t.portFlows ? port?.kgPerHour ?? 0 : t.kgPerHour ?? 0;
  const temperatureC = port?.temperatureC ?? t.temperatureC;
  const figure = edge.phase === 'GAS' && port?.acfm !== undefined ? `${fmtFlow(port.acfm)} ACFM` : `${fmtFlow(kgPerHour)} kg/h`;
  return {
    ...base,
    // The pipe animates while mass moves through it.
    activeFlowRate: kgPerHour > 0 ? Math.max(base.activeFlowRate, 1) : 0,
    ...(temperatureC !== undefined ? { temperatureC } : {}),
    liveText: kgPerHour > 0 ? `${figure}${temperatureC !== undefined ? ` · ${Math.round(temperatureC)} °C` : ''}` : undefined
  };
}

/** A pipe as a screen reader says it: the units it joins, by name. */
function pipeLabel(graph: ProcessGraph, e: ProcessEdge): string {
  const name = (id: string) => graph.nodes.find((n) => n.id === id)?.name ?? 'a unit';
  return `Pipe from ${name(e.sourceNodeId)} to ${name(e.targetNodeId)}`;
}

const fmtFlow = (v: number) => v.toLocaleString('en-US', { maximumFractionDigits: v >= 100 ? 0 : 1 });

export const ProcessCanvas: React.FC<ProcessCanvasProps> = ({
  initialViewMode = 'auto',
  onViewModeChange,
  graph: externalGraph,
  onGraphChange,
  onDesignUnitOp,
  onShowWhatsNew,
  isDockCollapsed: externalIsDockCollapsed,
  onToggleDockCollapse: externalOnToggleDockCollapse,
  historyKey
}) => {
  const { palette, canvasTokens, font, theme } = useTheme();
  const sparkle = useMemo(() => canvasSparkle(palette.background.canvas, theme === 'light' ? 'light' : 'dark'), [palette.background.canvas, theme]);
  const assistantRoute = useAssistantRoute();
  const OsakaJadePalette = palette;
  const { isMobile, viewMode } = useMobileViewport();
  const [internalDockCollapsed, setInternalDockCollapsed] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return window.innerWidth < 960;
  });

  const isDockCollapsed = externalIsDockCollapsed ?? internalDockCollapsed;
  const handleToggleDock = externalOnToggleDockCollapse ?? (() => setInternalDockCollapsed((prev) => !prev));

  const [userModeOverride, setUserModeOverride] = useState<'field' | 'canvas' | null>(
    initialViewMode !== 'auto' ? initialViewMode : null
  );

  const activeMode = userModeOverride ?? (initialViewMode !== 'auto' ? initialViewMode : viewMode);

  useEffect(() => {
    onViewModeChange?.(activeMode);
  }, [activeMode, onViewModeChange]);

  const [graph, setGraph] = useState<ProcessGraph>(externalGraph || PAINT_CANNING_LINE);
  // Every edit goes through updateGraph, which calls onGraphChange outside
  // setGraph's updater (a parent setState inside it would run during a child's
  // render, and twice under StrictMode).
  const graphRef = useRef(graph);
  graphRef.current = graph;
  const commitGraph = useCallback(
    (next: ProcessGraph) => {
      graphRef.current = next;
      setGraph(next);
      onGraphChange?.(next);
    },
    [onGraphChange]
  );

  // Undo history: whole flowsheets, which are small. `coalesce` names what an
  // edit touches, so a run of keystrokes or a slider drag is one step.
  const historyRef = useRef<{ past: ProcessGraph[]; future: ProcessGraph[]; lastKey?: string | undefined; lastAt: number }>({
    past: [],
    future: [],
    lastAt: 0
  });
  const [historySize, setHistorySize] = useState({ past: 0, future: 0 });
  const syncHistorySize = () =>
    setHistorySize({ past: historyRef.current.past.length, future: historyRef.current.future.length });
  const pushHistory = (prev: ProcessGraph, coalesce?: string) => {
    const h = historyRef.current;
    const now = Date.now();
    const merge = coalesce !== undefined && h.lastKey === coalesce && now - h.lastAt < COALESCE_MS;
    if (!merge) {
      h.past.push(prev);
      if (h.past.length > HISTORY_LIMIT) h.past.shift();
    }
    h.future = [];
    h.lastKey = coalesce;
    h.lastAt = now;
    syncHistorySize();
  };

  const updateGraph = useCallback(
    (fn: (prev: ProcessGraph) => ProcessGraph, opts?: { coalesce?: string }) => {
      const prev = graphRef.current;
      const next = fn(prev);
      if (next === prev) return;
      pushHistory(prev, opts?.coalesce);
      commitGraph(next);
    },
    [commitGraph]
  );

  // Size, turn or mirror a unit, and route a pipe by hand. Drawing only: a run gives the same numbers.
  const setNodeLayout = useCallback(
    (nodeId: string, layout: NodeLayout | undefined) => {
      updateGraph((prev) => ({
        ...prev,
        nodes: prev.nodes.map((n) => {
          if (n.id !== nodeId) return n;
          const { layout: _old, ...rest } = n;
          return layout ? { ...rest, layout } : rest;
        })
      }));
    },
    [updateGraph]
  );
  const setNodeLayouts = useCallback(
    (nodeIds: string[], change: (layout: NodeLayout | undefined, node: ProcessNode) => NodeLayout | undefined) => {
      if (!nodeIds.length) return;
      const ids = new Set(nodeIds);
      updateGraph((prev) => ({
        ...prev,
        nodes: prev.nodes.map((n) => {
          if (!ids.has(n.id)) return n;
          const { layout: old, ...rest } = n;
          const layout = change(old, n);
          return layout ? { ...rest, layout } : rest;
        })
      }));
    },
    [updateGraph]
  );
  const setEdgeRoute = useCallback(
    (edgeId: string, waypoints: { x: number; y: number }[] | undefined) => {
      updateGraph((prev) => ({
        ...prev,
        edges: prev.edges.map((e) => {
          if (e.id !== edgeId) return e;
          const { waypoints: _old, ...rest } = e;
          return waypoints?.length ? { ...rest, waypoints } : rest;
        })
      }));
    },
    [updateGraph]
  );

  const undo = useCallback(() => {
    const h = historyRef.current;
    const prev = h.past.pop();
    if (!prev) return;
    h.future.push(graphRef.current);
    h.lastKey = undefined;
    syncHistorySize();
    commitGraph(prev);
  }, [commitGraph]);

  const redo = useCallback(() => {
    const h = historyRef.current;
    const next = h.future.pop();
    if (!next) return;
    h.past.push(graphRef.current);
    h.lastKey = undefined;
    syncHistorySize();
    commitGraph(next);
  }, [commitGraph]);
  const [isRunning, setIsRunning] = useState(false);
  const [isForgeHubOpen, setIsForgeHubOpen] = useState(false);
  const [publishing, setPublishing] = useState<ProcessNode | null>(null);
  const [publishSuggestion, setPublishSuggestion] = useState<PublishSuggestion | null>(null);
  // The in-app assistant works on this flowsheet; its changes go through the
  // same undoable path as the engineer's.
  const agentHost = useMemo<AgentHost>(
    () => ({
      getGraph: () => graphRef.current,
      commit: (next) => updateGraph(() => next),
      requestPublish: (nodeId, suggestion) => {
        const n = graphRef.current.nodes.find((x) => x.id === nodeId);
        if (!n) return;
        setPublishSuggestion({ ...(suggestion as PublishSuggestion), requestedByClient: true });
        setPublishing(n);
      }
    }),
    [updateGraph]
  );
  // An MCP client asking to publish a unit: open the dialog for the engineer to decide.
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ nodeId: string; request: PublishSuggestion }>).detail;
      const n = graphRef.current.nodes.find((x) => x.id === d?.nodeId);
      if (!n) return;
      setPublishSuggestion({ ...d.request, requestedByClient: true });
      setPublishing(n);
    };
    window.addEventListener('pf-mcp-publish-request', on);
    return () => window.removeEventListener('pf-mcp-publish-request', on);
  }, []);
  const [isEquipmentPaletteOpen, setIsEquipmentPaletteOpen] = useState(false);
  const [popOutNodeId, setPopOutNodeId] = useState<string | null>(null);

  // The flow instance, to bring a newly added unit into view.
  const flowRef = useRef<ReactFlowInstance | null>(null);
  // A stream picked in the stream table: its pipe selected, its two units in view.
  const showStream = useCallback(
    (edgeId: string) => {
      const e = graph.edges.find((x) => x.id === edgeId);
      if (!e) return;
      setIsStreamTableOpen(false);
      setNodes((ns) => ns.map((n) => (n.selected ? { ...n, selected: false } : n)));
      setEdges((es) => es.map((x) => ({ ...x, selected: x.id === edgeId })));
      window.setTimeout(() => flowRef.current?.fitView({ nodes: [{ id: e.sourceNodeId }, { id: e.targetNodeId }], padding: 0.5, duration: 400, maxZoom: 1.2 }), 80);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [graph.edges]
  );
  const showNewUnit = useCallback(() => {
    // After the node is measured: fit the sheet, gently, without zooming in past 1x.
    window.setTimeout(() => flowRef.current?.fitView({ padding: 0.25, duration: 300, maxZoom: 1 }), 60);
  }, []);

  const handleAddNode = useCallback(
    (added: ProcessNode) => {
      // To the right of the line, not on top of the last unit added.
      const newNode = { ...added, position: placeNextTo(graphRef.current) };
      updateGraph((prev) => {
        const nextGraph = {
          ...prev,
          nodes: [...prev.nodes, newNode]
        };
        return nextGraph;
      });
      showNewUnit();
      // Immediately select and open the Unit-Op Pop-Out Studio Drawer!
      setPopOutNodeId(newNode.id);
    },
    [updateGraph, showNewUnit]
  );

  // Sync external graph changes (from project import, template switcher, etc.)
  // A graph from outside that is not the one this canvas just sent up: an MCP
  // client adding a unit, or an import. Undoable, like any other edit; a
  // different project (historyKey) starts a fresh history instead.
  const lastHistoryKey = useRef(historyKey);
  useEffect(() => {
    if (!externalGraph || externalGraph === graphRef.current) return;
    if (lastHistoryKey.current !== historyKey) {
      lastHistoryKey.current = historyKey;
      historyRef.current = { past: [], future: [], lastAt: 0 };
      syncHistorySize();
    } else {
      pushHistory(graphRef.current);
    }
    graphRef.current = externalGraph;
    setGraph(externalGraph);
  }, [externalGraph, historyKey]);

  const [telemetry, setTelemetry] = useState<PlantTelemetryState>(() => ({
    simulatedTimeSeconds: 0,
    totalPackaged: 0,
    totalScrapped: 0,
    averageRatePerMin: 0,
    activeBottleneck: null,
    diagnostics: [],
    bottlenecks: validateProcessGraph(graph).bottlenecks
  }));

  // The static bottleneck follows the flowsheet: computed once, it went on
  // naming a unit from the previous project after switching.
  useEffect(() => {
    setTelemetry((t) => ({ ...t, bottlenecks: validateProcessGraph(graph).bottlenecks }));
  }, [graph]);

  const animTimerRef = useRef<NodeJS.Timeout | null>(null);

  /**
   * The engine's own result, and a playhead into the telemetry it recorded.
   *
   * Playback replays the telemetry the engine recorded; every figure on the
   * canvas comes from SimulationResult.
   */
  const [simResult, setSimResult] = useState<SimulationResult | null>(null);
  /** The flowsheet the last run was made on (its process content, not its drawing): results go stale when it changes. */
  const [runFingerprint, setRunFingerprint] = useState<string | null>(null);
  /** The flowsheet the last run was made on, for comparing it with a pinned run. */
  const [runGraph, setRunGraph] = useState<ProcessGraph | null>(null);
  /** A run the engineer pinned: later runs are shown against it. A different flowsheet drops it. */
  const [pinnedRun, setPinnedRun] = useState<RunSide | null>(null);
  useEffect(() => setPinnedRun(null), [graph.id]);
  const fingerprint = useMemo(() => graphFingerprint(graph), [graph]);
  // The steady state of the flowsheet as it is, solved (in milliseconds) whenever its process content changes.
  // Not while a run is shown: the run's figures are the ones on the canvas then.
  const steady = useMemo<SteadyResult | null>(() => {
    if (simResult || graph.nodes.length === 0) return null;
    try {
      return solveSteadyState(graph, { maxIterations: 2000 });
    } catch {
      return null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fingerprint, simResult]);
  const status = useMemo(
    () => flowsheetStatus({ graph, result: simResult, stale: Boolean(simResult && runFingerprint !== fingerprint), steady }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fingerprint, simResult, runFingerprint, steady]
  );
  /** How long a run simulates, minutes: a batch line's batches take hours, so it starts longer. */
  const [runMinutes, setRunMinutes] = useState(() => defaultRunMinutes(graph));
  useEffect(() => setRunMinutes(defaultRunMinutes(graph)), [graph.id]);
  /** A moment's message on the status bar ("Saved the flowsheet as …"). */
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(t);
  }, [notice]);
  /** The problem F4 last opened. */
  const [problemCursor, setProblemCursor] = useState(-1);
  useEffect(() => setProblemCursor(-1), [status]);
  const [playheadIndex, setPlayheadIndex] = useState(0);

  /** Distinct sample times in the recorded telemetry, ascending. */
  const sampleTimes = useMemo(() => {
    if (!simResult) return [] as number[];
    return [...new Set(simResult.telemetryLog.map((t) => t.timeSeconds))].sort((a, b) => a - b);
  }, [simResult]);

  /** Every node's recorded state at the current playhead. */
  const snapshotByNode = useMemo(() => {
    const map = new Map<string, NodeTelemetrySnapshot>();
    if (!simResult || sampleTimes.length === 0) return map;
    const t = sampleTimes[Math.min(playheadIndex, sampleTimes.length - 1)];
    for (const entry of simResult.telemetryLog) {
      if (entry.timeSeconds === t) map.set(entry.nodeId, entry);
    }
    return map;
  }, [simResult, sampleTimes, playheadIndex]);

  /** The run at the playhead, for the copilot and the toolbar: they move with the canvas, not jump to the end. */
  const runView = useMemo<RunView | undefined>(() => {
    if (!simResult || sampleTimes.length === 0) return undefined;
    return { result: simResult, graph: runGraph ?? graph, timeSeconds: sampleTimes[Math.min(playheadIndex, sampleTimes.length - 1)]!, snapshot: snapshotByNode };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [simResult, runGraph, sampleTimes, playheadIndex, snapshotByNode]);

  /** A line whose product is bulk (liquid, powder): read in kg, not units. */
  const bulkLine = useMemo(
    () =>
      simResult
        ? simResult.totalUnitsPackaged === 0 && simResult.totalFluidDeliveredKg > 0
        : graph.nodes.some((n) => terminalRole(n) === 'product') &&
          graph.edges.filter((e) => terminalRole(graph.nodes.find((n) => n.id === e.targetNodeId)) === 'product').every((e) => e.stream.type === 'CONTINUOUS_FLUID'),
    [simResult, graph]
  );

  /** What the line's product outlets have received by the playhead. */
  const liveTelemetry = useMemo<PlantTelemetryState>(() => {
    if (!runView) return telemetry;
    let units = 0;
    let productKg = 0;
    // What has left the line, counted as the engine counts it: product outlets, and every
    // unit at the end of a line that makes items (a palletizer with nothing after it).
    for (const n of graph.nodes) {
      const s = runView.snapshot.get(n.id);
      if (terminalRole(n) === 'product') {
        units += s?.unitsProduced ?? 0;
        productKg += s?.levelKg ?? 0;
        continue;
      }
      const atEnd = !terminalRole(n) && !graph.edges.some((e) => e.sourceNodeId === n.id);
      if (atEnd && s && s.flowGpm === undefined) units += s.unitsProduced;
    }
    const t = runView.timeSeconds;
    return { ...telemetry, simulatedTimeSeconds: t, totalPackaged: units, productKg, averageRatePerMin: t > 0 ? (units / t) * 60 : 0 };
  }, [runView, telemetry, graph.nodes, graph.edges]);

  const [nodes, setNodes] = useState<Node[]>(() =>
    graph.nodes.map((pNode) => ({
      id: pNode.id,
      type: nodeTypeOf(pNode),
      ariaLabel: `${pNode.name}. Enter opens it.`,
      position: pNode.position,
      data: {
        processNode: pNode,
        state: 'IDLE',
        unitsProduced: 0,
        unitsScrapped: 0,
        bufferLevel: 0,
        instantaneousRate: 0,
        activeSubAgentId: pNode.assignedSubAgentId || `subagent-${pNode.id}`,
        subAgentChatHistory: [],
        onOpenPopOutStudio: (id: string) => setPopOutNodeId(id),
        onLayoutChange: setNodeLayout
      } satisfies CanvasNodeData
    }))
  );

  const [edges, setEdges] = useState<Edge[]>(() =>
    graph.edges.map((pEdge) => ({
      id: pEdge.id,
      ariaLabel: pipeLabel(graph, pEdge),
      source: pEdge.sourceNodeId,
      target: pEdge.targetNodeId,
      sourceHandle: pEdge.sourcePortId,
      targetHandle: pEdge.targetPortId,
      type: 'animatedStreamEdge',
      data: {
        processEdge: pEdge,
        ...phaseOfEdge(graph.nodes, pEdge),
        isBackpressureBlocked: false,
        // Nothing flows until the simulation says so; pipes animate on flow.
        activeFlowRate: 0,
        onRouteChange: setEdgeRoute
      } satisfies CanvasEdgeData
    }))
  );

  // When graph structure changes, reconstruct nodes/edges while preserving any user-dragged positions
  useEffect(() => {
    setNodes((existingNodes) =>
      graph.nodes.map((pNode) => {
        const existing = existingNodes.find((n) => n.id === pNode.id);
        return {
          id: pNode.id,
          type: nodeTypeOf(pNode),
          ariaLabel: `${pNode.name}. Enter opens it.`,
          // The flowsheet's position, so undoing a move moves the unit back.
          position: pNode.position,
          selected: existing?.selected ?? false,
          data: {
            processNode: pNode,
            state: snapshotByNode.get(pNode.id)?.state ?? 'IDLE',
            unitsProduced: snapshotByNode.get(pNode.id)?.unitsProduced ?? 0,
            unitsScrapped: snapshotByNode.get(pNode.id)?.unitsScrapped ?? 0,
            bufferLevel: snapshotByNode.get(pNode.id)?.bufferLevel ?? 0,
            instantaneousRate: snapshotByNode.get(pNode.id)?.instantaneousRatePerMin ?? 0,
            ...liquidOf(snapshotByNode.get(pNode.id)),
            activeSubAgentId: pNode.assignedSubAgentId || `subagent-${pNode.id}`,
            subAgentChatHistory: [],
            onOpenPopOutStudio: (id: string) => setPopOutNodeId(id),
            onLayoutChange: setNodeLayout
          } satisfies CanvasNodeData
        };
      })
    );

    setEdges((existingEdges) =>
      graph.edges.map((pEdge) => ({
        id: pEdge.id,
        selected: existingEdges.find((e) => e.id === pEdge.id)?.selected ?? false,
        ariaLabel: pipeLabel(graph, pEdge),
        source: pEdge.sourceNodeId,
        target: pEdge.targetNodeId,
        sourceHandle: pEdge.sourcePortId,
        targetHandle: pEdge.targetPortId,
        type: 'animatedStreamEdge',
        data: {
          processEdge: pEdge,
          ...phaseOfEdge(graph.nodes, pEdge),
          // Blocked upstream, as the engine reports it.
          ...pipeState(snapshotByNode.get(pEdge.sourceNodeId), { sourcePortId: pEdge.sourcePortId, ...phaseOfEdge(graph.nodes, pEdge) }),
          onRouteChange: setEdgeRoute
        } satisfies CanvasEdgeData
      }))
    );
  }, [graph]);

  // When telemetry or isRunning changes, update node/edge data in-place without resetting user coordinates
  useEffect(() => {
    setNodes((nds) =>
      nds.map((n) => {
        const pNode = (n.data as CanvasNodeData).processNode;
        return {
          ...n,
          data: {
            ...n.data,
            state: snapshotByNode.get(pNode.id)?.state ?? 'IDLE',
            unitsProduced: snapshotByNode.get(pNode.id)?.unitsProduced ?? 0,
            unitsScrapped: snapshotByNode.get(pNode.id)?.unitsScrapped ?? 0,
            bufferLevel: snapshotByNode.get(pNode.id)?.bufferLevel ?? 0,
            instantaneousRate: snapshotByNode.get(pNode.id)?.instantaneousRatePerMin ?? 0,
            ...liquidOf(snapshotByNode.get(pNode.id))
          }
        };
      })
    );

    setEdges((eds) =>
      eds.map((e) => ({
        ...e,
        data: {
          ...e.data,
          temperatureC: undefined,
          ...pipeState(snapshotByNode.get((e.data as CanvasEdgeData).processEdge.sourceNodeId), {
            sourcePortId: (e.data as CanvasEdgeData).processEdge.sourcePortId,
            ...((e.data as CanvasEdgeData).phase ? { phase: (e.data as CanvasEdgeData).phase } : {})
          })
        }
      }))
    );
  }, [snapshotByNode, isRunning]);

  // What each pipe carries: the card on hover (the run at the playhead, else the steady state),
  // and before a run the steady figure drawn on it in place of its design flow.
  const streamCards = useMemo(() => {
    if (runView) {
      const t = runView.timeSeconds;
      return cardsFromRun(streamStates(graph, snapshotByNode), 'at ' + Math.floor(t / 60) + ':' + String(Math.floor(t % 60)).padStart(2, '0') + ' of the run');
    }
    return steady?.status === 'converged' ? cardsFromSteady(graph, steady) : new Map<string, StreamCard>();
  }, [runView, steady, graph, snapshotByNode]);
  const steadyFigures = useMemo(
    () =>
      steady?.status === 'converged'
        ? new Map(steady.streams.map((x) => [x.id, { label: pipeFigure(x.phase, x), ...(x.temperatureC !== undefined ? { temperatureC: x.temperatureC } : {}) }]))
        : new Map<string, { label: string; temperatureC?: number }>(),
    [steady]
  );
  useEffect(() => {
    setEdges((eds) =>
      eds.map((e) => {
        const { card: _c, steady: _s, ...rest } = e.data as CanvasEdgeData;
        const card = streamCards.get(e.id);
        const fig = simResult ? undefined : steadyFigures.get(e.id);
        return { ...e, data: { ...rest, ...(card ? { card } : {}), ...(fig?.label ? { steady: fig } : {}) } };
      })
    );
  }, [streamCards, steadyFigures, simResult, graph]);

  const onNodesChange: OnNodesChange = useCallback(
    (changes) => {
      setNodes((nds) => applyNodeChanges(changes, nds));

      // Was: only position changes reached the flowsheet. Deleting a node hid
      // it on screen but left it in the saved project and the simulation,
      // and it came back on the next rebuild.
      const removed = new Set(changes.filter((c) => c.type === 'remove').map((c) => c.id));
      const moved = new Map<string, { x: number; y: number }>();
      for (const c of changes) {
        if (c.type !== 'position' || !c.position || c.dragging) continue;
        // A click without a drag reports the same position: not an edit,
        // and not an undo step.
        const was = graphRef.current.nodes.find((n) => n.id === c.id)?.position;
        if (was && was.x === c.position.x && was.y === c.position.y) continue;
        moved.set(c.id, c.position);
      }
      if (removed.size === 0 && moved.size === 0) return;
      updateGraph((prev) => ({
        ...prev,
        nodes: prev.nodes
          .filter((n) => !removed.has(n.id))
          .map((n) => (moved.has(n.id) ? { ...n, position: moved.get(n.id)! } : n)),
        // A stream to or from a deleted unit goes with it.
        edges: prev.edges.filter((e) => !removed.has(e.sourceNodeId) && !removed.has(e.targetNodeId))
      }));
    },
    [updateGraph]
  );

  const onEdgesChange: OnEdgesChange = useCallback(
    (changes) => {
      setEdges((eds) => applyEdgeChanges(changes, eds));
      const removed = new Set(changes.filter((c) => c.type === 'remove').map((c) => c.id));
      if (removed.size === 0) return;
      updateGraph((prev) => ({ ...prev, edges: prev.edges.filter((e) => !removed.has(e.id)) }));
    },
    [updateGraph]
  );

  /**
   * The pipe a unit being dragged would drop into: a unit with nothing piped
   * to it, held over a pipe. Dropped there, it goes into the pipe
   * (protocol spliceUnit): A to B becomes A to the unit to B.
   */
  const [spliceEdgeId, setSpliceEdgeId] = useState<string | null>(null);
  const spliceRef = useRef<string | null>(null);
  const setSplice = (id: string | null) => {
    if (spliceRef.current === id) return;
    spliceRef.current = id;
    setSpliceEdgeId(id);
  };
  const pipeUnder = (x: number, y: number): string | null => {
    for (const el of document.elementsFromPoint(x, y)) {
      const id = el.closest('.react-flow__edge')?.getAttribute('data-id');
      if (id) return id;
    }
    return null;
  };
  const unpiped = (nodeId: string) => {
    const g = graphRef.current;
    const n = g.nodes.find((x) => x.id === nodeId);
    return Boolean(n) && !terminalRole(n!) && !g.edges.some((e) => e.sourceNodeId === nodeId || e.targetNodeId === nodeId);
  };
  const onNodeDrag = useCallback((event: MouseEvent | TouchEvent, n: { id: string }) => {
    // A touch drag reads its first finger.
    const at = 'touches' in event ? event.touches[0] : event;
    setSplice(unpiped(n.id) && at ? pipeUnder(at.clientX, at.clientY) : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const onNodeDragStop = useCallback(
    (_event: MouseEvent | TouchEvent, n: { id: string }) => {
      const edgeId = spliceRef.current;
      setSplice(null);
      if (!edgeId) return;
      const tried = spliceUnit(graphRef.current, n.id, edgeId);
      if (!tried.ok) {
        setNotice(tried.reason);
        return;
      }
      updateGraph((prev) => {
        const r = spliceUnit(prev, n.id, edgeId);
        return r.ok ? r.graph : prev;
      });
      const name = graphRef.current.nodes.find((x) => x.id === n.id)?.name ?? 'The unit';
      setNotice(`${unitTag(name) ?? name} is in the pipe now.`);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [updateGraph]
  );
  // The pipe it would go into, lit while the unit is held over it.
  useEffect(() => {
    setEdges((eds) =>
      eds.map((e) => {
        const on = e.id === spliceEdgeId;
        return Boolean((e.data as CanvasEdgeData).spliceTarget) === on ? e : { ...e, data: { ...e.data, spliceTarget: on } };
      })
    );
  }, [spliceEdgeId]);

  const onConnect: OnConnect = useCallback(
    (connection: Connection) => {
      if (!connection.source || !connection.target) return;
      // The stream type follows the port it leaves from (fluid or containers),
      // or, for a feed arrow not yet piped, the unit it is piped into.
      const g = graphRef.current;
      const sourceNode = g.nodes.find((n) => n.id === connection.source);
      const targetNode = g.nodes.find((n) => n.id === connection.target);
      const sourcePort =
        sourceNode?.outputs.find((p) => p.id === connection.sourceHandle) ?? sourceNode?.outputs[0];
      const targetPort = targetNode?.inputs.find((p) => p.id === connection.targetHandle) ?? targetNode?.inputs[0];
      const fallback = { id: 'out-1', name: 'out', type: 'DISCRETE_OUTPUT', flowDimension: 'DISCRETE_CONTAINER' } as const;
      // The same default stream an MCP client's add_stream gets (protocol/connect.ts).
      const newEdge: ProcessEdge = {
        id: `e-${connection.source}-${connection.target}-${Date.now()}`,
        sourceNodeId: connection.source,
        targetNodeId: connection.target,
        sourcePortId: connection.sourceHandle || 'out-1',
        targetPortId: connection.targetHandle || 'in-1',
        stream: defaultStreamFor(
          sourcePort && targetPort ? effectivePortKind(g, sourceNode, sourcePort, targetNode, targetPort) : sourcePort ?? fallback,
          sourceNode && targetNode ? defaultFluidFor(sourceNode, targetNode) : undefined
        )
      };
      // A feed or outlet arrow takes on the kind of the unit it is piped to.
      updateGraph((prev) => addStreamToGraph(prev, newEdge));
    },
    [updateGraph]
  );

  const [simSpeed, setSimSpeed] = useState<number>(1);

  // Toolbar labels give way to icons (with tooltips) when the canvas is narrow.
  // A callback ref, not an effect with []: the canvas area is not in the
  // first render (the field view or a loading state can come first), so an
  // effect that ran once found no element and never watched the width.
  // Narrower still (the 1024 px window with the dock open): drop the status
  // word and the unit count too; the dock shows both. An open unit panel lies
  // over the canvas's right side, so the toolbar has that much less room.
  const [canvasWidth, setCanvasWidth] = useState(1200);
  // How much of the canvas's right side the open unit panel covers, measured: the panel sits in the window, not the canvas.
  const [panelOverlap, setPanelOverlap] = useState(0);
  const canvasElRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const canvasEl = canvasElRef.current;
    const panel = popOutNodeId ? document.querySelector<HTMLElement>('[data-unit-panel]') : null;
    if (!canvasEl || !panel) {
      setPanelOverlap(0);
      return;
    }
    setPanelOverlap(Math.max(0, Math.round(canvasEl.getBoundingClientRect().right - panel.getBoundingClientRect().left)));
  }, [popOutNodeId, canvasWidth]);
  const toolbarRoom = canvasWidth - panelOverlap;
  const compactToolbar = toolbarRoom < 1060;
  const tightToolbar = toolbarRoom < 820;
  // Narrowest (a small window with a unit open): the shortcut hint and playback speed go too; the command palette has both.
  const crampedToolbar = toolbarRoom < 780;
  const observerRef = useRef<ResizeObserver | null>(null);
  const canvasAreaRef = useCallback((el: HTMLDivElement | null) => {
    observerRef.current?.disconnect();
    observerRef.current = null;
    canvasElRef.current = el;
    if (!el) return;
    // Measure now, so the first paint is right without waiting for the observer.
    setCanvasWidth(el.getBoundingClientRect().width);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([entry]) => {
      setCanvasWidth(entry?.contentRect.width ?? 1200);
    });
    ro.observe(el);
    observerRef.current = ro;
  }, []);
  useEffect(() => () => observerRef.current?.disconnect(), []);

  /** Removes units (with their streams) and streams, as one undo step. */
  const deleteElements = useCallback(
    (nodeIds: string[], edgeIds: string[] = []) => {
      if (nodeIds.length === 0 && edgeIds.length === 0) return;
      const nodeSet = new Set(nodeIds);
      const edgeSet = new Set(edgeIds);
      updateGraph((prev) => ({
        ...prev,
        nodes: prev.nodes.filter((n) => !nodeSet.has(n.id)),
        edges: prev.edges.filter(
          (e) => !edgeSet.has(e.id) && !nodeSet.has(e.sourceNodeId) && !nodeSet.has(e.targetNodeId)
        )
      }));
      setPopOutNodeId((open) => (open && nodeSet.has(open) ? null : open));
    },
    [updateGraph]
  );

  const duplicateNode = useCallback(
    (nodeId: string) => {
      const src = graphRef.current.nodes.find((n) => n.id === nodeId);
      if (!src) return;
      const { assignedSubAgentId: _agent, ...rest } = structuredClone(src);
      const copy: ProcessNode = {
        ...rest,
        id: `${src.kind.toLowerCase()}-${Date.now().toString(36)}`,
        // "Pump (copy)" copied again is "Pump (copy)", not "Pump (copy) (copy)".
        name: `${src.name.replace(/ \(copy\)$/, '')} (copy)`,
        position: { x: src.position.x + 220, y: src.position.y + 40 }
      };
      updateGraph((prev) => ({ ...prev, nodes: [...prev.nodes, copy] }));
      setNodes((nds) => nds.map((n) => ({ ...n, selected: false })));
      setPopOutNodeId(copy.id);
    },
    [updateGraph]
  );

  const [renamingNodeId, setRenamingNodeId] = useState<string | null>(null);
  const renameNode = useCallback(
    (nodeId: string, name: string) => {
      updateGraph((prev) => ({ ...prev, nodes: prev.nodes.map((n) => (n.id === nodeId ? { ...n, name } : n)) }));
    },
    [updateGraph]
  );

  const selectedNodeIds = useMemo(() => nodes.filter((n) => n.selected).map((n) => n.id), [nodes]);
  const selectedEdgeIds = useMemo(() => edges.filter((e) => e.selected).map((e) => e.id), [edges]);
  const hasSelection = selectedNodeIds.length + selectedEdgeIds.length > 0;
  const deleteSelection = useCallback(
    () => deleteElements(selectedNodeIds, selectedEdgeIds),
    [deleteElements, selectedNodeIds, selectedEdgeIds]
  );

  // Right-click menu on a unit or a stream.
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; kind: 'node' | 'edge'; id: string } | null>(null);

  // Editing shortcuts: undo, redo, delete, duplicate. Left alone while typing,
  // so a text box keeps its own undo and Backspace.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target)) return;
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (mod && key === 'z' && !e.shiftKey) {
        e.preventDefault();
        undo();
      } else if (mod && (key === 'y' || (key === 'z' && e.shiftKey))) {
        e.preventDefault();
        redo();
      } else if (mod && key === 'd') {
        const target = selectedNodeIds[0] ?? popOutNodeId;
        if (target) {
          e.preventDefault();
          duplicateNode(target);
        }
      } else if (!mod && (e.key === 'Delete' || e.key === 'Backspace') && hasSelection) {
        e.preventDefault();
        deleteSelection();
      } else if (!mod && !e.altKey && selectedNodeIds.length && (key === 'r' || key === 'f' || e.key === '+' || e.key === '=' || e.key === '-')) {
        e.preventDefault();
        if (key === 'r') setNodeLayouts(selectedNodeIds, (l) => rotateLayout(l, e.shiftKey ? -1 : 1));
        else if (key === 'f') setNodeLayouts(selectedNodeIds, (l) => flipLayout(l));
        else {
          const k = e.key === '-' ? 1 / 1.15 : 1.15;
          setNodeLayouts(selectedNodeIds, (l) => scaleLayout(l, resolvedLayout(l).scale * k));
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [undo, redo, duplicateNode, deleteSelection, hasSelection, selectedNodeIds, popOutNodeId, setNodeLayouts]);

  // Enter on a unit focused from the keyboard opens it in the studio, as a click does.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Enter') return;
      const el = document.activeElement as HTMLElement | null;
      if (!el?.classList.contains('react-flow__node')) return;
      const id = el.getAttribute('data-id');
      if (id) {
        e.preventDefault();
        setPopOutNodeId(id);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Keyboard shortcut: Spacebar to toggle simulation
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const activeTag = (document.activeElement?.tagName || '').toLowerCase();
      if (e.code === 'Space' && activeTag !== 'input' && activeTag !== 'textarea') {
        e.preventDefault();
        handleToggleSimulation();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isRunning, graph]);

  // Simulation execution loop
  useEffect(() => {
    if (isRunning) {
      const intervalMs = Math.max(200, Math.round(1000 / simSpeed));
      // Advance the playhead through the engine's recorded samples. simSpeed
      // changes how fast the recording is replayed; it does not change the
      // numbers, because the run already happened.
      animTimerRef.current = setInterval(() => {
        setPlayheadIndex((i) => (sampleTimes.length === 0 ? 0 : Math.min(i + playbackStep(sampleTimes.length), sampleTimes.length - 1)));
      }, intervalMs);
    } else {
      if (animTimerRef.current) {
        clearInterval(animTimerRef.current);
      }
    }
    return () => {
      if (animTimerRef.current) clearInterval(animTimerRef.current);
    };
  }, [isRunning, simSpeed, sampleTimes.length]);

  const handleToggleSimulation = () => {
    if (!isRunning && graph.nodes.length === 0) return;
    if (!isRunning) {
      // Execute the deterministic engine
      const sim = new SimulationEngine(graph);
      const res = sim.run(runMinutes);
      const validation = validateProcessGraph(graph);
      setSimResult(res);
      setRunFingerprint(graphFingerprint(graph));
      setRunGraph(graph);
      setPlayheadIndex(0);

      setTelemetry({
        simulatedTimeSeconds: res.simulatedTimeSeconds,
        totalPackaged: res.totalUnitsPackaged,
        totalScrapped: res.totalUnitsScrapped,
        productKg: res.totalFluidDeliveredKg,
        averageRatePerMin: res.averageLineThroughputUnitsPerMin,
        activeBottleneck: validation.bottlenecks.bottleneckNodeId,
        diagnostics: validation.diagnostics,
        bottlenecks: validation.bottlenecks
      });
      setIsRunning(true);
    } else {
      setIsRunning(false);
    }
  };

  // Ctrl+K: every action from the keyboard.
  const [isPaletteOpen, setIsPaletteOpen] = useState(false);
  const [isStreamTableOpen, setIsStreamTableOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setIsPaletteOpen((o) => !o);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const flowsheetImage = useCallback(async (): Promise<Blob> => {
    const viewport = canvasElRef.current?.querySelector('.react-flow__viewport') as HTMLElement | null;
    const all = flowRef.current?.getNodes() ?? [];
    if (!viewport || all.length === 0) throw new Error('There is nothing on the flowsheet to draw.');
    return renderFlowsheetPng(
      viewport,
      all,
      {
        title: graph.name,
        lines: [`${graph.nodes.length} units, ${graph.edges.length} streams`, status.headline]
      },
      { background: OsakaJadePalette.background.canvas, ink: OsakaJadePalette.text.primary, muted: OsakaJadePalette.text.muted, rule: OsakaJadePalette.border.default, font: 'Inter, system-ui, sans-serif', mono: 'ui-monospace, monospace' }
    );
  }, [graph, status]);
  const exportImage = useCallback(async () => {
    try {
      const name = imageFileName(graph.name);
      saveBlob(await flowsheetImage(), name);
      setNotice(`Saved the flowsheet as ${name}`);
    } catch (e) {
      setNotice(`Could not save the image: ${(e as Error).message}`);
    }
  }, [flowsheetImage, graph.name]);
  const copyImage = useCallback(async () => {
    try {
      await copyPng(flowsheetImage());
      setNotice('Copied the flowsheet as an image: paste it into a document or a chat');
    } catch (e) {
      setNotice(`Could not copy the image: ${(e as Error).message}`);
    }
  }, [flowsheetImage]);

  const openNextProblem = useCallback(() => {
    const withUnits = status.problems.filter((p) => p.nodeId && graph.nodes.some((n) => n.id === p.nodeId));
    if (!withUnits.length) return;
    const next = (problemCursor + 1) % withUnits.length;
    const id = withUnits[next]!.nodeId!;
    setProblemCursor(next);
    setPopOutNodeId(id);
    flowRef.current?.fitView({ nodes: [{ id }], duration: 300, maxZoom: 1.2, padding: 0.8 });
  }, [status, problemCursor, graph.nodes]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'F4' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        openNextProblem();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openNextProblem]);

  // After a run, each unit's share of it working, starved, blocked and down.
  useEffect(() => {
    setNodes((nds) =>
      nds.map((n) => {
        const r = simResult?.nodeReports[n.id];
        const { shares: _drop, ...rest } = n.data as CanvasNodeData;
        if (!r || n.type !== 'industrialNode' || r.totalTimeSeconds <= 0) return (n.data as CanvasNodeData).shares ? { ...n, data: rest } : n;
        const t = r.totalTimeSeconds;
        return { ...n, data: { ...rest, shares: { busy: r.busyTimeSeconds / t, starved: r.starvedTimeSeconds / t, blocked: r.blockedTimeSeconds / t, down: r.downTimeSeconds / t } } };
      })
    );
  }, [simResult, graph]);

  // Each unit's worst problem, for the mark on its drawing.
  useEffect(() => {
    const worst = new Map<string, { severity: 'error' | 'warning'; message: string }>();
    for (const p of status.problems) {
      if (!p.nodeId) continue;
      const had = worst.get(p.nodeId);
      if (!had || (had.severity === 'warning' && p.severity === 'error')) worst.set(p.nodeId, { severity: p.severity, message: p.message });
    }
    setNodes((nds) =>
      nds.map((n) => {
        const issue = worst.get(n.id);
        const had = (n.data as CanvasNodeData).issue;
        if (!issue && !had) return n;
        if (issue && had && issue.message === had.message && issue.severity === had.severity) return n;
        const { issue: _drop, ...rest } = n.data as CanvasNodeData;
        return { ...n, data: issue ? { ...rest, issue } : rest };
      })
    );
  }, [status]);

  const handleResetSimulation = () => {
    setIsRunning(false);
    setTelemetry({
      simulatedTimeSeconds: 0,
      totalPackaged: 0,
      totalScrapped: 0,
      averageRatePerMin: 0,
      activeBottleneck: null,
      diagnostics: [],
      bottlenecks: validateProcessGraph(graph).bottlenecks
    });
    setSimResult(null);
    setRunFingerprint(null);
    setRunGraph(null);
    setPlayheadIndex(0);
  };

  const handleInsertNodeFromForgeHub = (added: ProcessNode) => {
    const newNode = { ...added, position: placeNextTo(graphRef.current) };
    showNewUnit();
    updateGraph((prev) => {
      const nextGraph = {
        ...prev,
        nodes: [...prev.nodes, newNode]
      };
      return nextGraph;
    });
  };

  const handleUpdateNodeConfig = (nodeId: string, newConfig: Record<string, unknown>) => {
    updateGraph((prev) => {
      const nextGraph = {
        ...prev,
        nodes: prev.nodes.map((n) => (n.id === nodeId ? { ...n, config: newConfig as ProcessNode['config'] } : n))
      };
      return nextGraph;
    }, { coalesce: `config:${nodeId}` });
  };

  /**
   * A pipe runs from an outlet nozzle to an inlet nozzle of another unit, and
   * carries one kind of stream: fluid cannot be piped into a conveyor. The
   * handles already make outlets sources and inlets targets; this also stops
   * duplicate pipes and loops back into the same unit.
   */
  const isValidConnection: IsValidConnection = useCallback((c) => {
    if (!c.source || !c.target || c.source === c.target) return false;
    const g = graphRef.current;
    const fromNode = g.nodes.find((n) => n.id === c.source);
    const toNode = g.nodes.find((n) => n.id === c.target);
    const from = fromNode?.outputs.find((p) => p.id === c.sourceHandle);
    const to = toNode?.inputs.find((p) => p.id === c.targetHandle);
    if (!from || !to) return false;
    // Liquid to liquid, items to items; a feed or outlet not yet piped takes either.
    if (!portsFit(g, fromNode, from, toNode, to)) return false;
    return !g.edges.some(
      (e) =>
        e.sourceNodeId === c.source &&
        e.targetNodeId === c.target &&
        e.sourcePortId === c.sourceHandle &&
        e.targetPortId === c.targetHandle
    );
  }, []);

  /** The nozzle editor adds and removes ports along with nozzles. */
  const handleUpdateNodeShape = (
    nodeId: string,
    shape: { dressing: ProcessNode['dressing']; inputs: ProcessNode['inputs']; outputs: ProcessNode['outputs'] }
  ) => {
    updateGraph((prev) => ({
      ...prev,
      nodes: prev.nodes.map((n) =>
        n.id === nodeId ? { ...n, dressing: shape.dressing, inputs: shape.inputs, outputs: shape.outputs } : n
      )
    }));
  };

  /** A redrawn unit: its contract's drawing and the dressing drawn from it, as one change (one undo). */
  const handleRedrawNode = (nodeId: string, config: ProcessNode['config'], dressing: ProcessNode['dressing']) => {
    updateGraph((prev) => ({
      ...prev,
      nodes: prev.nodes.map((n) => (n.id === nodeId ? { ...n, config, dressing } : n))
    }));
  };

  const handleUpdateNodeDressing = (nodeId: string, updatedDressing: any) => {
    updateGraph((prev) => {
      const nextGraph = {
        ...prev,
        nodes: prev.nodes.map((n) => (n.id === nodeId ? { ...n, dressing: updatedDressing } : n))
      };
      return nextGraph;
    }, { coalesce: `dressing:${nodeId}` });
  };

  const popOutNode = useMemo(() => {
    return graph.nodes.find((n) => n.id === popOutNodeId) || null;
  }, [graph.nodes, popOutNodeId]);

  if (activeMode === 'field') {
    return (
      <div style={{ width: '100%', height: '100%', overflow: 'hidden' }}>
        <MobileFieldView
          graph={graph}
          telemetry={liveTelemetry}
          {...(runView ? { run: runView } : {})}
          bulkLine={bulkLine}
          isRunning={isRunning}
          onToggleSimulation={handleToggleSimulation}
          onResetSimulation={handleResetSimulation}
          onSwitchToCanvas={() => setUserModeOverride('canvas')}
          onUpdateNodeConfig={handleUpdateNodeConfig}
          onUpdateNodeDressing={handleUpdateNodeDressing}
        />
      </div>
    );
  }

  return (
    <div
      style={{
        display: 'flex',
        width: '100%',
        height: '100%',
        ...sparkle,
        overflow: 'hidden',
        position: 'relative'
      }}
    >
      {/* Center Interactive Flow Canvas */}
      <div ref={canvasAreaRef} style={{ flex: 1, position: 'relative', height: '100%', minWidth: 0, minHeight: 0 }}>
        {/* Simulation toolbar. Centred by a full-width row rather than
            left: 50% + translate, which gives an absolutely positioned box only
            half the canvas to lay out in and made every label wrap. */}
        <div
          style={{
            position: 'absolute',
            top: 12,
            left: 12,
            // Centred in what is visible: an open unit panel covers the canvas's right side.
            right: panelOverlap + 12,
            zIndex: 10,
            display: 'flex',
            justifyContent: 'center',
            pointerEvents: 'none'
          }}
        >
          <div
            role="toolbar"
            aria-label="Simulation"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: 6,
              borderRadius: 14,
              backgroundColor: OsakaJadePalette.background.surfaceElevated,
              border: `1px solid ${OsakaJadePalette.border.subtle}`,
              boxShadow: '0 6px 24px rgba(0, 0, 0, 0.22)',
              pointerEvents: 'auto',
              whiteSpace: 'nowrap',
              maxWidth: '100%',
              overflowX: 'auto'
            }}
          >
            <Tooltip side="bottom" content={graph.nodes.length === 0 ? 'Add equipment first: there is nothing to simulate' : `${isRunning ? 'Pause' : 'Run'} the simulation · Space`}>
              <Button
                variant={isRunning ? 'warning' : 'primary'}
                icon={isRunning ? <Pause size={15} /> : <Play size={15} />}
                onClick={handleToggleSimulation}
                aria-label={isRunning ? 'Pause' : 'Run'}
                aria-disabled={!isRunning && graph.nodes.length === 0}
                data-disabled={!isRunning && graph.nodes.length === 0 ? '' : undefined}
              >
                {!compactToolbar && (isRunning ? 'Pause' : 'Run')}
              </Button>
            </Tooltip>

            {onDesignUnitOp && (
              <Tooltip content="Describe equipment that has no model yet: your AI model writes it and the engine checks the physics">
                <Button variant="ghost" icon={<SquarePen size={15} />} onClick={onDesignUnitOp} aria-label="Design unit op">
                  {!compactToolbar && 'Design unit op'}
                </Button>
              </Tooltip>
            )}

            <Tooltip content="Pumps, tanks, reactors, fillers, conveyors, and your own designs">
              <Button variant="ghost" icon={<Plus size={15} />} onClick={() => setIsEquipmentPaletteOpen(true)} aria-label="Add equipment">
                {!compactToolbar && 'Add equipment'}
              </Button>
            </Tooltip>

            <Tooltip content="Every stream: where it runs, its phase, flow and temperature">
              <Button variant="ghost" icon={<Rows3 size={15} />} onClick={() => setIsStreamTableOpen(true)} aria-label="Stream table">
                {!compactToolbar && 'Streams'}
              </Button>
            </Tooltip>

            {!crampedToolbar && (
              <Tooltip content="Every action from the keyboard">
                <Button variant="ghost" icon={<Search size={14} />} onClick={() => setIsPaletteOpen(true)} aria-label="Open the command palette">
                  <span style={{ color: OsakaJadePalette.text.muted, fontSize: 12, fontFamily: font.mono }}>Ctrl K</span>
                </Button>
              </Tooltip>
            )}

            <div style={{ width: 1, height: 20, backgroundColor: OsakaJadePalette.border.subtle, flexShrink: 0 }} />

            <Button variant="ghost" iconOnly icon={<RotateCcw size={15} />} label="Reset the run" onClick={handleResetSimulation} />
            <Button variant="ghost" iconOnly icon={<Undo2 size={15} />} label="Undo · Ctrl+Z" onClick={undo} disabled={historySize.past === 0} />
            <Button variant="ghost" iconOnly icon={<Redo2 size={15} />} label="Redo · Ctrl+Y" onClick={redo} disabled={historySize.future === 0} />
            <Button
              variant="ghost"
              iconOnly
              icon={<Trash2 size={15} />}
              label={hasSelection ? 'Delete the selection · Delete' : 'Select a unit or a stream to delete it'}
              onClick={deleteSelection}
              disabled={!hasSelection}
            />

            <div style={{ width: 1, height: 20, backgroundColor: OsakaJadePalette.border.subtle, flexShrink: 0 }} />

            {/* Playback speed */}
            <div
              role="group"
              aria-label="Playback speed"
              style={{
                display: crampedToolbar ? 'none' : 'flex',
                alignItems: 'center',
                gap: 2,
                height: 32,
                boxSizing: 'border-box',
                padding: 2,
                borderRadius: 9,
                backgroundColor: OsakaJadePalette.background.surface,
                border: `1px solid ${OsakaJadePalette.border.subtle}`,
                flexShrink: 0
              }}
            >
              {[1, 2, 5].map((speed) => (
                <button
                  key={speed}
                  type="button"
                  onClick={() => setSimSpeed(speed)}
                  aria-pressed={simSpeed === speed}
                  style={{
                    height: 26,
                    minWidth: 30,
                    padding: '0 6px',
                    borderRadius: 7,
                    fontSize: 12,
                    fontWeight: 600,
                    border: 'none',
                    backgroundColor: simSpeed === speed ? OsakaJadePalette.background.surfaceElevated : 'transparent',
                    color: simSpeed === speed ? OsakaJadePalette.text.primary : OsakaJadePalette.text.muted,
                    boxShadow: simSpeed === speed ? `inset 0 0 0 1px ${OsakaJadePalette.border.default}` : 'none',
                    cursor: 'pointer'
                  }}
                >
                  {speed}×
                </button>
              ))}
            </div>

            <div style={{ width: 1, height: 20, backgroundColor: OsakaJadePalette.border.subtle, flexShrink: 0 }} />

            {/* Run length: how much time the next run simulates */}
            <div
              role="group"
              aria-label="Run length"
              title="How long the next run simulates"
              style={{
                display: crampedToolbar ? 'none' : 'flex',
                alignItems: 'center',
                gap: 2,
                height: 32,
                boxSizing: 'border-box',
                padding: 2,
                borderRadius: 9,
                backgroundColor: OsakaJadePalette.background.surface,
                border: `1px solid ${OsakaJadePalette.border.subtle}`,
                flexShrink: 0
              }}
            >
              {RUN_LENGTHS.map((x) => (
                <button
                  key={x.minutes}
                  type="button"
                  onClick={() => setRunMinutes(x.minutes)}
                  aria-pressed={runMinutes === x.minutes}
                  title={`Run for ${x.long}`}
                  style={{
                    height: 26,
                    minWidth: 32,
                    padding: '0 6px',
                    borderRadius: 7,
                    fontSize: 12,
                    fontWeight: 600,
                    fontFamily: font.mono,
                    border: 'none',
                    backgroundColor: runMinutes === x.minutes ? OsakaJadePalette.background.surfaceElevated : 'transparent',
                    color: runMinutes === x.minutes ? OsakaJadePalette.text.primary : OsakaJadePalette.text.muted,
                    boxShadow: runMinutes === x.minutes ? `inset 0 0 0 1px ${OsakaJadePalette.border.default}` : 'none',
                    cursor: 'pointer'
                  }}
                >
                  {x.short}
                </button>
              ))}
            </div>

            <div style={{ width: 1, height: 20, backgroundColor: OsakaJadePalette.border.subtle, flexShrink: 0 }} />

            {/* Readout */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, fontSize: 12, padding: '0 4px', flexShrink: 0 }}>
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  fontWeight: 600,
                  color: isRunning ? OsakaJadePalette.jade[300] : OsakaJadePalette.text.muted
                }}
              >
                <span
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: '50%',
                    backgroundColor: isRunning ? OsakaJadePalette.jade[400] : 'transparent',
                    border: `1.5px solid ${isRunning ? OsakaJadePalette.jade[400] : OsakaJadePalette.text.muted}`
                  }}
                />
                {!tightToolbar && <span style={{ minWidth: '7ch' }}>{isRunning ? 'Running' : 'Stopped'}</span>}
              </span>
              {/* Fixed widths and tabular digits: the bar keeps its size as the counts climb. */}
              <span
                title={bulkLine ? 'Average product rate' : 'Average output rate'}
                style={{ fontFamily: font.mono, color: OsakaJadePalette.text.primary, minWidth: '7ch', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}
              >
                {bulkLine
                  ? Math.round(liveTelemetry.simulatedTimeSeconds > 0 ? ((liveTelemetry.productKg ?? 0) / liveTelemetry.simulatedTimeSeconds) * 3600 : 0).toLocaleString()
                  : Math.round(liveTelemetry.averageRatePerMin)}
                <span style={{ color: OsakaJadePalette.text.muted }}>{bulkLine ? ' kg/h' : '/min'}</span>
              </span>
              {!tightToolbar && (
              <span
                title={bulkLine ? 'Product delivered' : 'Units finished'}
                style={{ fontFamily: font.mono, color: OsakaJadePalette.text.primary, minWidth: '11ch', fontVariantNumeric: 'tabular-nums' }}
              >
                {bulkLine ? Math.round(liveTelemetry.productKg ?? 0).toLocaleString() : liveTelemetry.totalPackaged.toLocaleString()}
                <span style={{ color: OsakaJadePalette.text.muted }}>{bulkLine ? ' kg' : ' units'}</span>
              </span>
              )}
              {(() => {
                // The unit that limits the line: from the run while there is
                // one, from the static analysis before. Shown either way, so
                // starting a run does not add a chip and widen the bar.
                const id = telemetry.activeBottleneck ?? telemetry.bottlenecks.bottleneckNodeId;
                const unit = id ? graph.nodes.find((n) => n.id === id) : undefined;
                if (!unit) return null;
                const tag = unitTag(unit.name);
                return (
                  <button
                    type="button"
                    onClick={() => setPopOutNodeId(unit.id)}
                    title={`Limits the line: ${unit.name}. Click to open it.`}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      height: 24,
                      maxWidth: 150,
                      padding: '0 8px',
                      borderRadius: draftingRadius.soft,
                      backgroundColor: tint(palette.status.blocked, 0.12),
                      color: OsakaJadePalette.status.blocked,
                      border: `1px solid ${tint(palette.status.blocked, 0.35)}`,
                      fontSize: 12,
                      fontWeight: 600,
                      cursor: 'pointer',
                      flexShrink: 0
                    }}
                  >
                    <AlertTriangle size={13} style={{ flexShrink: 0 }} />
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{tag ?? unit.name}</span>
                  </button>
                );
              })()}
            </div>
          </div>
        </div>

        {/* An empty flowsheet: a quiet pointer to the two ways to add a unit,
            not a card of suggestions. It never blocks the canvas. */}
        {nodes.length === 0 && (
          <div
            style={{
              position: 'absolute',
              top: '50%',
              left: '50%',
              transform: 'translate(-50%, -50%)',
              zIndex: 5,
              width: 420,
              maxWidth: 'calc(100% - 32px)',
              textAlign: 'center',
              pointerEvents: 'none'
            }}
          >
            <div style={{ fontSize: 16, fontWeight: 600, color: OsakaJadePalette.text.primary }}>Start the line</div>
            <div style={{ fontSize: 13, color: OsakaJadePalette.text.secondary, marginTop: 4 }}>Place a feed, the equipment and an outlet, then pipe them together.</div>
            <div style={{ display: 'flex', justifyContent: 'center', gap: 8, marginTop: 12, flexWrap: 'wrap', pointerEvents: 'auto' }}>
              {onDesignUnitOp && (
                <Button icon={<SquarePen size={14} />} onClick={onDesignUnitOp}>
                  Design a unit op
                </Button>
              )}
              <Button variant="primary" icon={<Plus size={14} />} onClick={() => setIsEquipmentPaletteOpen(true)}>
                Add equipment
              </Button>
            </div>
            <div style={{ fontSize: 12, color: OsakaJadePalette.text.muted, marginTop: 10, lineHeight: 1.5 }}>
              {assistantRoute === 'claude-desktop'
                ? 'Or ask your MCP client to design one; it appears here when it passes the checks.'
                : 'A designed unit is checked by the engine before it can be placed.'}
            </div>
          </div>
        )}

        <ReactFlow
          nodes={nodes}
          edges={edges}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onConnect={onConnect}
          onNodeDrag={onNodeDrag}
          onNodeDragStop={onNodeDragStop}
          isValidConnection={isValidConnection}
          connectionLineComponent={PipeConnectionLine}
          connectionRadius={28}
          onNodeClick={(_event, n) => setPopOutNodeId(n.id)}
          // Delete is handled above, so a unit and its streams go as one
          // undo step (React Flow would report them as two changes).
          deleteKeyCode={null}
          onNodeContextMenu={(event, n) => {
            event.preventDefault();
            setNodes((nds) => nds.map((x) => ({ ...x, selected: x.id === n.id })));
            setContextMenu({ x: event.clientX, y: event.clientY, kind: 'node', id: n.id });
          }}
          onEdgeContextMenu={(event, e) => {
            event.preventDefault();
            setEdges((eds) => eds.map((x) => ({ ...x, selected: x.id === e.id })));
            setContextMenu({ x: event.clientX, y: event.clientY, kind: 'edge', id: e.id });
          }}
          onPaneClick={() => setContextMenu(null)}
          onPaneContextMenu={(event) => {
            event.preventDefault();
            setContextMenu(null);
          }}
          onMoveStart={() => setContextMenu(null)}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          fitView
          fitViewOptions={{ maxZoom: 1, padding: 0.2 }}
          onInit={(instance) => (flowRef.current = instance)}
          minZoom={0.2}
          maxZoom={2.0}
        >
          <Background color={canvasTokens.gridLineColor} gap={20} size={1} />
          <Controls
            style={{
              backgroundColor: OsakaJadePalette.background.surface,
              border: `1px solid ${OsakaJadePalette.border.default}`,
              borderRadius: draftingRadius.soft,
              fill: OsakaJadePalette.text.primary,
              // Above the status bar.
              marginBottom: 40
            }}
          />
        </ReactFlow>

        <StatusBar status={notice ? { ...status, detail: notice } : status} cursor={problemCursor} onNext={openNextProblem} rightInset={panelOverlap} />

        <PointMenu
          at={contextMenu ? { x: contextMenu.x, y: contextMenu.y } : null}
          onClose={() => setContextMenu(null)}
          label={contextMenu?.kind === 'edge' ? 'Stream' : 'Unit'}
          items={
            !contextMenu
              ? []
              : contextMenu.kind === 'node'
                ? [
                    { label: 'Open in studio', icon: <SquarePen size={14} />, onSelect: () => setPopOutNodeId(contextMenu.id) },
                    {
                      label: 'Rename',
                      icon: <Pencil size={14} />,
                      onSelect: () => {
                        setPopOutNodeId(contextMenu.id);
                        setRenamingNodeId(contextMenu.id);
                      }
                    },
                    { label: 'Duplicate', shortcut: 'Ctrl+D', icon: <Copy size={14} />, onSelect: () => duplicateNode(contextMenu.id) },
                    { label: 'Rotate right', shortcut: 'R', icon: <RotateCw size={14} />, onSelect: () => setNodeLayouts([contextMenu.id], (l) => rotateLayout(l, 1)), separatorBefore: true },
                    { label: 'Rotate left', shortcut: 'Shift+R', icon: <RotateCcw size={14} />, onSelect: () => setNodeLayouts([contextMenu.id], (l) => rotateLayout(l, -1)) },
                    { label: 'Mirror', shortcut: 'F', icon: <FlipHorizontal2 size={14} />, onSelect: () => setNodeLayouts([contextMenu.id], (l) => flipLayout(l)) },
                    ...(graph.nodes.find((n) => n.id === contextMenu.id)?.layout
                      ? [{ label: 'Natural size and orientation', icon: <Maximize2 size={14} />, onSelect: () => setNodeLayout(contextMenu.id, undefined) }]
                      : []),
                    { label: 'Delete unit', shortcut: 'Del', icon: <Trash2 size={14} />, danger: true, separatorBefore: true, onSelect: () => deleteElements([contextMenu.id]) }
                  ]
                : [
                    ...(graph.edges.find((e) => e.id === contextMenu.id)?.waypoints?.length
                      ? [{ label: 'Route around equipment', icon: <Route size={14} />, onSelect: () => setEdgeRoute(contextMenu.id, undefined) }]
                      : []),
                    { label: 'Delete stream', shortcut: 'Del', icon: <Trash2 size={14} />, danger: true, onSelect: () => deleteElements([], [contextMenu.id]) }
                  ]
          }
        />
      </div>

      {/* Persistent Master Orchestrator Dock */}
      <MasterOrchestratorDock
        graph={graph}
        bottlenecks={telemetry.bottlenecks}
        telemetry={liveTelemetry}
        {...(runView ? { run: runView } : {})}
        bulkLine={bulkLine}
        steady={steady}
        stale={status.tone === 'stale'}
        pinned={pinnedRun}
        onPin={() => simResult && setPinnedRun({ graph: runGraph ?? graph, result: simResult })}
        onUnpin={() => setPinnedRun(null)}
        onSeek={(fraction: number) => setPlayheadIndex(Math.round(Math.max(0, Math.min(1, fraction)) * Math.max(0, sampleTimes.length - 1)))}
        isCollapsed={isDockCollapsed}
        onToggleCollapse={handleToggleDock}
        onAddNode={handleAddNode}
        onOpenPopOutStudio={(nodeId) => setPopOutNodeId(nodeId)}
        agentHost={agentHost}
      />

      {/* Double-Click Unit-Op Pop-Out Studio Drawer */}
      <UnitOpPopOutStudio
        node={popOutNode}
        {...(popOutNode ? neighbourContext(graph, popOutNode.id) : {})}
        isOpen={popOutNodeId !== null}
        onClose={() => setPopOutNodeId(null)}
        onDelete={(id) => deleteElements([id])}
        onDuplicate={duplicateNode}
        onRename={renameNode}
        startRenaming={renamingNodeId !== null && renamingNodeId === popOutNodeId}
        onRenameStarted={() => setRenamingNodeId(null)}
        graph={graph}
        bottleneckNodeId={telemetry.activeBottleneck ?? telemetry.bottlenecks.bottleneckNodeId}
        live={popOutNodeId && simResult ? snapshotByNode.get(popOutNodeId) : undefined}
        onOpenUnit={(id) => setPopOutNodeId(id)}
        onUpdateConfig={handleUpdateNodeConfig}
        onUpdateDressing={handleUpdateNodeDressing}
        onUpdateShape={handleUpdateNodeShape}
        onRedraw={handleRedrawNode}
        connectedPortIds={
          popOutNode
            ? new Set(
                graph.edges.flatMap((e) => [
                  ...(e.sourceNodeId === popOutNode.id ? [e.sourcePortId] : []),
                  ...(e.targetNodeId === popOutNode.id ? [e.targetPortId] : [])
                ])
              )
            : undefined
        }
        onPublishToForgeHub={(n) => setPublishing(n)}
      />

      <PublishUnitOpDialog
        node={publishing}
        {...(publishSuggestion ? { suggestion: publishSuggestion } : {})}
        onClose={() => {
          setPublishing(null);
          setPublishSuggestion(null);
        }}
      />

      {/* In-App Community UnitOp Library Modal */}
      <CommunityUnitOpLibraryModal
        isOpen={isForgeHubOpen}
        onClose={() => setIsForgeHubOpen(false)}
        onInsertNode={handleInsertNodeFromForgeHub}
      />

      {/* Industrial Equipment Palette Modal */}
      <CommandPalette
        open={isPaletteOpen}
        onClose={() => setIsPaletteOpen(false)}
        commands={[
          { id: 'run', group: 'Line', title: isRunning ? 'Pause the simulation' : 'Run the simulation', hint: 'Space', keywords: 'simulate start play stop', run: handleToggleSimulation },
          { id: 'reset', group: 'Line', title: 'Reset the simulation', keywords: 'restart clear', run: handleResetSimulation },
          { id: 'streams', group: 'Line', title: 'Show the stream table', keywords: 'streams flows report table temperatures', run: () => setIsStreamTableOpen(true) },
          ...RUN_LENGTHS.map((x): PaletteCommand => ({ id: `length-${x.minutes}`, group: 'Line', title: `Run for ${x.long}`, keywords: 'duration length time shift hours', run: () => setRunMinutes(x.minutes) })),
          { id: 'export-image', group: 'Flowsheet', title: 'Export the flowsheet as an image (PNG)', keywords: 'save picture png print report drawing pfd', run: () => void exportImage() },
          { id: 'copy-image', group: 'Flowsheet', title: 'Copy the flowsheet as an image', keywords: 'clipboard picture png paste', run: () => void copyImage() },
          ...(onShowWhatsNew ? [{ id: 'whats-new', group: 'Help', title: "What's new in ProcessForge", keywords: 'release notes changes update version changelog claude tools', run: onShowWhatsNew } satisfies PaletteCommand] : []),
          ...[1, 2, 5].map((x): PaletteCommand => ({ id: `speed-${x}`, group: 'Line', title: `Play back at ${x}×`, keywords: 'speed fast slow', run: () => setSimSpeed(x) })),
          ...(onDesignUnitOp ? [{ id: 'design', group: 'Equipment', title: 'Design a unit op…', keywords: 'new custom ai contract create', run: onDesignUnitOp }] : []),
          { id: 'palette', group: 'Equipment', title: 'Browse standard equipment…', keywords: 'add catalog library', run: () => setIsEquipmentPaletteOpen(true) },
          { id: 'community', group: 'Equipment', title: 'Browse the ProcessForge Library…', keywords: 'shared published', run: () => setIsForgeHubOpen(true) },
          ...STANDARD_EQUIPMENT_CATALOG.map(
            (item): PaletteCommand => ({
              id: `add-${item.id}`,
              group: 'Add equipment',
              title: `Add ${item.title}`,
              keywords: `add new ${item.short} ${item.subtitle} ${item.tags.join(' ')}`,
              run: () => handleAddNode(createStandardUnitOp(item))
            })
          ),
          ...graph.nodes.map(
            (n): PaletteCommand => ({
              id: `open-${n.id}`,
              group: 'Open a unit',
              title: `Open ${n.name}`,
              keywords: `go find zoom unit ${n.kind.replace(/_/g, ' ')}`,
              // Open it, and bring it into view on the sheet.
              run: () => {
                setPopOutNodeId(n.id);
                flowRef.current?.fitView({ nodes: [{ id: n.id }], duration: 300, maxZoom: 1.2, padding: 0.8 });
              }
            })
          ),
          ...(status.problems.some((p) => p.nodeId) ? [{ id: 'next-problem', group: 'Line', title: 'Open the next unit with a problem', hint: 'F4', keywords: 'error warning check fix next issue', run: openNextProblem }] : []),
          { id: 'undo', group: 'Edit', title: 'Undo', hint: 'Ctrl+Z', run: undo },
          { id: 'redo', group: 'Edit', title: 'Redo', hint: 'Ctrl+Y', run: redo }
        ]}
      />

      <StreamTable
        open={isStreamTableOpen}
        onOpenChange={setIsStreamTableOpen}
        graph={graph}
        snapshots={snapshotByNode}
        simulatedSeconds={runView?.timeSeconds ?? 0}
        {...(simResult ? { log: simResult.telemetryLog } : {})}
        onShow={showStream}
        steady={steady}
      />
      <EquipmentPaletteModal
        isOpen={isEquipmentPaletteOpen}
        onClose={() => setIsEquipmentPaletteOpen(false)}
        {...(onDesignUnitOp
          ? {
              onDesignNew: () => {
                setIsEquipmentPaletteOpen(false);
                onDesignUnitOp();
              }
            }
          : {})}
        onInsertNode={handleAddNode}
      />

      {/* Floating Toggle Button for Touch / Mobile Users to Return to Field View */}
      {isMobile && typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches && (
        <button
          onClick={() => setUserModeOverride('field')}
          style={{
            position: 'absolute',
            bottom: 20,
            left: 20,
            zIndex: 100,
            padding: '10px 16px',
            borderRadius: 24,
            backgroundColor: OsakaJadePalette.jade[500],
            color: OsakaJadePalette.text.inverse,
            border: `1px solid ${OsakaJadePalette.jade.glow}`,
            fontSize: 12,
            fontWeight: 700,
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            cursor: 'pointer'
          }}
        >
          <Layers size={14} />
          <span>Field View</span>
        </button>
      )}
    </div>
  );
};
