import { memo, useEffect, useMemo } from "react";
import { Background, BackgroundVariant, Controls, Handle, MarkerType, MiniMap, Position, ReactFlow, ReactFlowProvider, useReactFlow, type Edge, type Node, type NodeProps } from "@xyflow/react";
import dagre from "@dagrejs/dagre";
import "@xyflow/react/dist/style.css";
import type { Execution, Task } from "@/lib/types";
import { TONE_HEX, toneOf, statusLabel } from "@/lib/status";
import { formatDuration } from "@/lib/utils";

const NODE_W = 210;
const NODE_H = 62;

interface TaskNodeData extends Record<string, unknown> {
  task: Task;
  running: Execution | undefined;
  selected: boolean;
}

const TaskNode = memo(function TaskNode({ data }: NodeProps<Node<TaskNodeData>>) {
  const t = data.task;
  const color = TONE_HEX[toneOf(t.status)];
  const live = ["RUNNING", "QUEUED", "TESTING", "REVIEW_REQUIRED", "RETRYING"].includes(t.status);
  return (
    <div
      className="group relative cursor-pointer rounded-md border bg-[#0d1422] px-2.5 py-1.5 text-left shadow-lg shadow-black/30 transition-colors hover:bg-[#121b2c]"
      style={{ width: NODE_W, height: NODE_H, borderColor: data.selected ? "#38bdf8" : `${color}66`, boxShadow: live ? `0 0 0 1px ${color}55, 0 0 18px -4px ${color}` : undefined }}
    >
      <Handle type="target" position={Position.Left} className="!size-1.5 !border-0 !bg-[#334460]" />
      <span className="absolute inset-y-1.5 left-0 w-[3px] rounded-r" style={{ background: color }} />
      <div className="flex items-center gap-1.5 pl-1">
        <span className="truncate font-mono text-[10px] text-[#8494ad]">{t.key}</span>
        <span className="ml-auto shrink-0 rounded px-1 text-[9.5px] font-semibold uppercase tracking-wide" style={{ color, background: `${color}1f` }}>
          {statusLabel(t.status)}
        </span>
      </div>
      <div className="mt-0.5 truncate pl-1 text-[11.5px] font-medium leading-tight text-[#e3e9f3]" title={t.title}>
        {t.title}
      </div>
      <div className="mt-0.5 flex items-center gap-1.5 pl-1 text-[9.5px] text-[#5b6a83]">
        <span className="truncate">{t.type}{t.role ? ` · ${t.role}` : ""}</span>
        {t.attempts > 0 && <span className="ml-auto shrink-0">try {t.attempts}/{t.maxAttempts}</span>}
        {data.running && <span className="shrink-0 text-sky-300">{formatDuration(Date.now() - data.running.startedAt)}</span>}
      </div>
      <Handle type="source" position={Position.Right} className="!size-1.5 !border-0 !bg-[#334460]" />
    </div>
  );
});

const nodeTypes = { task: TaskNode };

function layout(tasks: Task[], executions: Execution[], selectedId: string | null): { nodes: Node<TaskNodeData>[]; edges: Edge[] } {
  const byKey = new Map(tasks.map((t) => [t.key, t]));
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const resolve = (ref: string) => byId.get(ref) ?? byKey.get(ref);
  const running = new Map(executions.filter((e) => e.status === "running").map((e) => [e.taskId, e]));

  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "LR", nodesep: 18, ranksep: 56, marginx: 20, marginy: 20 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const t of tasks) g.setNode(t.id, { width: NODE_W, height: NODE_H });

  const edges: Edge[] = [];
  const seen = new Set<string>();
  const addEdge = (from: Task, to: Task, kind: "dep" | "link") => {
    const id = `${from.id}->${to.id}`;
    if (seen.has(id) || from.id === to.id) return;
    seen.add(id);
    g.setEdge(from.id, to.id);
    const active = to.status === "RUNNING" || to.status === "QUEUED";
    const color = kind === "link" ? "#7c6bd6" : active ? "#3b9eff" : "#334460";
    edges.push({
      id,
      source: from.id,
      target: to.id,
      animated: active,
      style: { stroke: color, strokeWidth: kind === "link" ? 1.2 : 1.4, strokeDasharray: kind === "link" ? "4 3" : undefined },
      markerEnd: { type: MarkerType.ArrowClosed, color, width: 14, height: 14 },
    });
  };
  for (const t of tasks) {
    for (const d of t.dependencies) {
      const from = resolve(d);
      if (from) addEdge(from, t, "dep");
    }
    const target = typeof t.input?.targetTaskId === "string" ? resolve(t.input.targetTaskId) : undefined;
    if (target) addEdge(target, t, "link");
  }
  dagre.layout(g);
  const nodes: Node<TaskNodeData>[] = tasks.map((t) => {
    const n = g.node(t.id);
    return {
      id: t.id,
      type: "task",
      position: { x: (n?.x ?? 0) - NODE_W / 2, y: (n?.y ?? 0) - NODE_H / 2 },
      data: { task: t, running: running.get(t.id), selected: t.id === selectedId },
      draggable: false,
      connectable: false,
    };
  });
  return { nodes, edges };
}

function Inner({ tasks, executions, selectedId, onSelect, height }: Props) {
  const { nodes, edges } = useMemo(() => layout(tasks, executions, selectedId ?? null), [tasks, executions, selectedId]);
  const rf = useReactFlow();
  const count = tasks.length;
  useEffect(() => {
    const t = setTimeout(() => void rf.fitView({ padding: 0.15, maxZoom: 1.1, duration: 250 }), 30);
    return () => clearTimeout(t);
  }, [count, rf]);
  return (
    <div style={{ height }} className="w-full">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodeClick={(_, n) => onSelect(n.id)}
        fitView
        fitViewOptions={{ padding: 0.15, maxZoom: 1.1 }}
        minZoom={0.2}
        maxZoom={1.8}
        nodesDraggable={false}
        nodesConnectable={false}
        proOptions={{ hideAttribution: true }}
        colorMode="dark"
      >
        <Background variant={BackgroundVariant.Dots} gap={18} size={1} color="#1c2740" />
        <Controls showInteractive={false} position="bottom-left" />
        {count > 8 && <MiniMap className="max-lg:hidden" pannable zoomable nodeColor={(n) => TONE_HEX[toneOf((n.data as TaskNodeData).task.status)]} maskColor="rgb(7 11 19 / 0.7)" />}
      </ReactFlow>
    </div>
  );
}

interface Props {
  tasks: Task[];
  executions: Execution[];
  selectedId?: string | null;
  onSelect: (taskId: string) => void;
  height: number | string;
}

export default function WorkflowGraph(props: Props) {
  return (
    <ReactFlowProvider>
      <Inner {...props} />
    </ReactFlowProvider>
  );
}
