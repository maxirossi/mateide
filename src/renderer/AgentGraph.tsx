import { useMemo, useState } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  MiniMap,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type { TraceEvent } from "../shared";
import { useTheme } from "./theme";
import { Payload } from "./JsonView";
import { REASON_HINT, REASON_LABEL, agentTokens, fmtDuration, fmtTokens } from "./delegation";
import { t } from "../i18n/index.ts";
import { useLang } from "../i18n/useLang.ts";

type Category = "planning" | "frontend" | "backend" | "testing" | "security" | "devops" | "infra";

const CAT_COLOR: Record<Category, string> = {
  planning: "#a78bfa",
  frontend: "#38bdf8",
  backend: "#34d399",
  testing: "#f472b6",
  security: "#fb7185",
  devops: "#fbbf24",
  infra: "#94a3b8",
};
const CAT_LABEL: Record<Category, string> = {
  planning: "Planning",
  frontend: "Frontend",
  backend: "Backend",
  testing: "Testing",
  security: "Security",
  devops: "DevOps",
  infra: "Infra",
};

function agentCategory(name: string): Category {
  const n = name.toLowerCase();
  if (/tdd|test|e2e|playwright/.test(n)) return "testing";
  if (/front|ui|web/.test(n)) return "frontend";
  if (/back|api|server/.test(n)) return "backend";
  if (/security|review|audit/.test(n)) return "security";
  if (/devops|deploy|observability/.test(n)) return "devops";
  if (/architect|plan|orchestrator|help|explore|research/.test(n)) return "planning";
  return "infra";
}

const COL_W = 250;
const ROW_H = 118;
const PER_ROW = 5;
const TURN_W = 210;

type TurnData = { turn: number; label: string; time: string; agents: number; tools: number };
type AgentData = { event: TraceEvent; category: Category; selected: boolean; costly: boolean };
type ToolsData = { counts: [string, number][]; errors: number; selected: boolean; event: null };

function TurnNode({ data }: NodeProps<Node<TurnData>>) {
  useLang();
  return (
    <div className="g-node g-turn" style={{ width: TURN_W }}>
      <Handle type="source" position={Position.Right} className="g-handle" />
      <Handle type="target" position={Position.Top} className="g-handle" />
      <Handle type="source" id="down" position={Position.Bottom} className="g-handle" />
      <div className="g-row">
        <strong>{t("Turno {n}", { n: data.turn })}</strong>
        <span className="muted mono">{data.time}</span>
      </div>
      <p className="g-desc">«{data.label}»</p>
      <p className="g-meta">{t("{agents} agentes · {tools} tools", { agents: data.agents, tools: data.tools })}</p>
    </div>
  );
}

function AgentNode({ data }: NodeProps<Node<AgentData>>) {
  useLang();
  const color = CAT_COLOR[data.category];
  const a = data.event.agent;
  const ok = !data.event.isError && (a?.finished ?? true);
  return (
    <div
      className="g-node"
      style={{ width: 216, borderColor: data.selected ? color : `${color}66`, boxShadow: data.selected ? `0 0 0 1px ${color}, 0 0 14px ${color}55` : "none" }}
    >
      <Handle type="target" position={Position.Left} className="g-handle" style={{ background: color }} />
      <div className="g-row">
        <i className="g-dot" style={{ background: color }} />
        <span className="mono g-name">{data.event.name}</span>
      </div>
      {a?.description && <p className="g-desc">{a.description}</p>}
      {a && <p className="g-meta">{REASON_LABEL[a.reason]}</p>}
      <div className="g-row g-meta">
        <span className={ok ? "g-ok" : "g-warn"}>{data.event.isError ? "✕ error" : a?.finished === false ? `● ${t("en curso")}` : "✓ ok"}</span>
        <span>{a?.toolCalls ?? 0} tools</span>
        <span className={data.costly ? "g-warn" : ""}>{fmtTokens(agentTokens(data.event))} tok{data.costly ? " ▲" : ""}</span>
        {a?.model && <span className="muted">{a.model.replace("claude-", "")}</span>}
      </div>
    </div>
  );
}

function ToolsNode({ data }: NodeProps<Node<ToolsData>>) {
  return (
    <div className="g-node g-tools" style={{ width: 216, borderColor: data.selected ? "var(--accent)" : undefined }}>
      <Handle type="target" position={Position.Left} className="g-handle" />
      <div className="g-row">
        <i className="g-dot" style={{ background: "var(--muted)" }} />
        <span className="mono g-name">Tools</span>
        {data.errors > 0 && <span className="err-flag">{data.errors} error</span>}
      </div>
      <div className="chips g-chips">
        {data.counts.slice(0, 6).map(([n, c]) => (
          <span key={n} className="tool-badge">{n} ×{c}</span>
        ))}
      </div>
    </div>
  );
}

const nodeTypes = { turn: TurnNode, agent: AgentNode, tools: ToolsNode };

interface Built {
  nodes: Node[];
  edges: Edge[];
  events: Map<string, TraceEvent[]>;
  categories: Map<Category, number>;
}

function build(events: TraceEvent[], selected: string, costly: Set<TraceEvent>): Built {
  const turns = new Map<number, TraceEvent[]>();
  for (const e of events) if (e.turn > 0) turns.set(e.turn, [...(turns.get(e.turn) ?? []), e]);
  const nodes: Node[] = [];
  const edges: Edge[] = [];
  const evMap = new Map<string, TraceEvent[]>();
  const categories = new Map<Category, number>();
  let y = 0;
  let prevTurn: string | null = null;

  for (const [turn, evs] of [...turns.entries()].sort((a, b) => a[0] - b[0])) {
    const prompt = evs.find((e) => e.kind === "prompt");
    const agents = evs.filter((e) => e.kind === "agent");
    const tools = evs.filter((e) => e.kind === "tool");
    const turnId = `t${turn}`;
    const children: { id: string; node: Node }[] = [];

    agents.forEach((a, i) => {
      const id = `a${turn}-${i}`;
      const category = agentCategory(a.name);
      categories.set(category, (categories.get(category) ?? 0) + 1);
      evMap.set(id, [a]);
      children.push({ id, node: { id, type: "agent", position: { x: 0, y: 0 }, data: { event: a, category, selected: selected === id, costly: costly.has(a) } } });
    });
    if (tools.length > 0) {
      const c = new Map<string, number>();
      for (const t of tools) c.set(t.name, (c.get(t.name) ?? 0) + 1);
      const id = `x${turn}`;
      evMap.set(id, tools);
      children.push({
        id,
        node: { id, type: "tools", position: { x: 0, y: 0 }, data: { counts: [...c.entries()].sort((a, b) => b[1] - a[1]), errors: tools.filter((t) => t.isError).length, selected: selected === id, event: null } },
      });
    }

    const rows = Math.max(1, Math.ceil(children.length / PER_ROW));
    nodes.push({
      id: turnId,
      type: "turn",
      position: { x: 0, y: y + ((rows - 1) * ROW_H) / 2 },
      data: { turn, label: (prompt?.summary ?? "").replace(/\s+/g, " ").slice(0, 70), time: prompt?.time ? new Date(prompt.time).toLocaleTimeString() : "", agents: agents.length, tools: tools.length },
    });
    nodes.push({
      id: `band${turn}`,
      type: "group",
      selectable: false,
      draggable: false,
      position: { x: -16, y: y - 12 },
      style: { width: TURN_W + 40 + Math.min(children.length, PER_ROW) * COL_W, height: rows * ROW_H, background: "color-mix(in srgb, var(--muted) 5%, transparent)", border: "1px dashed var(--line)", borderRadius: 14, zIndex: -1 },
      data: {},
    });
    children.forEach((ch, i) => {
      ch.node.position = { x: TURN_W + 60 + (i % PER_ROW) * COL_W, y: y + Math.floor(i / PER_ROW) * ROW_H };
      nodes.push(ch.node);
      edges.push({ id: `e-${turnId}-${ch.id}`, source: turnId, target: ch.id, animated: ch.node.type === "agent", style: { stroke: ch.node.type === "agent" ? CAT_COLOR[(ch.node.data as AgentData).category] : "var(--muted)" } });
    });
    if (prevTurn) edges.push({ id: `c-${prevTurn}-${turnId}`, source: prevTurn, sourceHandle: "down", target: turnId, style: { stroke: "var(--muted)", strokeDasharray: "4 4" } });
    prevTurn = turnId;
    y += rows * ROW_H + 24;
  }
  return { nodes, edges, events: evMap, categories };
}

export function AgentGraph({ events, costly }: { events: TraceEvent[]; costly: Set<TraceEvent> }) {
  const colorMode = useTheme().theme;
  const [selected, setSelected] = useState("");
  const built = useMemo(() => build(events, selected, costly), [events, selected, costly]);
  const picked = built.events.get(selected) ?? null;

  if (built.nodes.length === 0) return <p className="muted">{t("Sin turnos para graficar.")}</p>;
  return (
    <div className="graph-wrap">
      <div className="graph-legend">
        {[...built.categories.entries()].map(([c, n]) => (
          <span key={c}><i className="g-dot" style={{ background: CAT_COLOR[c] }} /> {CAT_LABEL[c]} {n}</span>
        ))}
        {built.categories.size === 0 && <span className="muted">{t("Esta sesión no delegó en subagentes.")}</span>}
      </div>
      <div className="graph-body">
        <div className="graph-canvas">
          <ReactFlow
            className={colorMode}
            nodes={built.nodes}
            edges={built.edges}
            nodeTypes={nodeTypes}
            fitView
            minZoom={0.1}
            nodesDraggable={false}
            nodesConnectable={false}
            onNodeClick={(_, n) => n.type !== "group" && n.type !== "turn" && setSelected(n.id)}
            onPaneClick={() => setSelected("")}
            proOptions={{ hideAttribution: true }}
          >
            <Background variant={BackgroundVariant.Dots} gap={18} />
            <Controls showInteractive={false} />
            <MiniMap pannable zoomable />
          </ReactFlow>
        </div>
        {picked && (
          <aside className="graph-side">
            {picked.map((e, i) => (
              <div key={i} className="g-side-item">
                <div className="g-row"><span className="tool-badge">{e.kind === "agent" ? `⎇ ${e.name}` : e.name}</span>{e.isError && <span className="err-flag">error</span>}</div>
                {e.agent && (
                  <p className="muted small">
                    {REASON_LABEL[e.agent.reason]} — {REASON_HINT[e.agent.reason]}<br />
                    {fmtTokens(e.agent.inputTokens)} in / {fmtTokens(e.agent.outputTokens)} out / {fmtTokens(e.agent.cacheReadTokens)} cache · {fmtDuration(e.durationMs) || t("sin duración")}
                  </p>
                )}
                <p className="mono g-sum">{e.summary}</p>
                {e.result && <Payload text={e.result} className="ev-result mono" />}
              </div>
            ))}
          </aside>
        )}
      </div>
    </div>
  );
}
