// Frontier graph — goal-v3 §4.3: the search. Nodes: subgoal, hypothesis,
// approach, probe, result, dead_end. Edges: decomposes, spawns, tests, yields,
// prunes. Must stay acyclic (checked on every write); depends_on[] gates
// eligibility. Anchors tie probes to knowledge nodes (§4.4). Pruning is
// archival (§4.5): dead ends keep dead_reason and their assumptions.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  FrontierEdgeKindSchema,
  FrontierNodeKindSchema,
  type Anchor,
  type FrontierEdgeKind,
  type FrontierGraph,
  type FrontierNode,
} from "../mea/types.ts";
import { writeAtomic } from "../mea/types.ts";

export type { FrontierGraph, FrontierNode };

export class CycleError extends Error {}

export class FrontierStore {
  private graph: FrontierGraph | null = null;
  private readonly file: string;
  private readonly anchors: Anchor[] = [];

  constructor(runDir: string, private readonly runId: string) {
    this.file = path.join(runDir, "state/graph/frontier.json");
  }

  async load(): Promise<FrontierGraph> {
    if (this.graph) return this.graph;
    try {
      this.graph = JSON.parse(await fsp.readFile(this.file, "utf8")) as FrontierGraph;
    } catch {
      this.graph = { run_id: this.runId, nodes: [], edges: [] };
    }
    return this.graph;
  }

  async save(): Promise<void> {
    if (!this.graph) return;
    this.assertAcyclic(this.graph);
    await writeAtomic(this.file, JSON.stringify(this.graph, null, 2) + "\n");
  }

  /** Checked on every write (goal §4.3). */
  assertAcyclic(graph: FrontierGraph): void {
    const adjacency = new Map<string, string[]>();
    for (const edge of graph.edges) {
      const list = adjacency.get(edge.src) ?? [];
      list.push(edge.dst);
      adjacency.set(edge.src, list);
    }
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const visit = (nodeId: string): void => {
      if (visited.has(nodeId)) return;
      if (visiting.has(nodeId)) throw new CycleError(`frontier cycle at ${nodeId}`);
      visiting.add(nodeId);
      for (const next of adjacency.get(nodeId) ?? []) visit(next);
      visiting.delete(nodeId);
      visited.add(nodeId);
    };
    for (const node of graph.nodes) visit(node.id);
  }

  async addNode(node: Omit<FrontierNode, "created_at">): Promise<FrontierNode> {
    const graph = await this.load();
    const full: FrontierNode = {
      ...node,
      kind: FrontierNodeKindSchema.parse(node.kind),
      created_at: new Date().toISOString(),
    };
    graph.nodes.push(full);
    await this.save();
    return full;
  }

  async addEdge(src: string, dst: string, kind: FrontierEdgeKind): Promise<void> {
    const graph = await this.load();
    graph.edges.push({ src, dst, kind: FrontierEdgeKindSchema.parse(kind) });
    await this.save();
  }

  async setStatus(nodeId: string, status: FrontierNode["status"], extra?: Partial<FrontierNode>): Promise<void> {
    const graph = await this.load();
    const node = graph.nodes.find((n) => n.id === nodeId);
    if (!node) throw new Error(`unknown frontier node ${nodeId}`);
    node.status = status;
    Object.assign(node, extra ?? {});
    await this.save();
  }

  registerAnchor(anchor: Anchor): void {
    this.anchors.push(anchor);
  }

  get anchorTable(): Anchor[] {
    return [...this.anchors];
  }

  /** Eligibility: open nodes whose depends_on are all done (goal §4.3). */
  async eligible(): Promise<FrontierNode[]> {
    const graph = await this.load();
    const statusById = new Map(graph.nodes.map((n) => [n.id, n.status]));
    return graph.nodes.filter(
      (n) =>
        n.status === "open" &&
        (n.depends_on ?? []).every((dep) => statusById.get(dep) === "done"),
    );
  }

  static async initFile(runDir: string, runId: string): Promise<void> {
    const file = path.join(runDir, "state/graph/frontier.json");
    if (!pathExists(file)) {
      await writeAtomic(file, JSON.stringify({ run_id: runId, nodes: [], edges: [] }, null, 2) + "\n");
    }
  }
}

function pathExists(file: string): boolean {
  return fs.existsSync(file);
}

export async function readFrontierFile(runDir: string): Promise<FrontierGraph | null> {
  try {
    return JSON.parse(await fsp.readFile(path.join(runDir, "state/graph/frontier.json"), "utf8")) as FrontierGraph;
  } catch {
    return null;
  }
}
