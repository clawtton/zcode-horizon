// Knowledge graph — goal-v3 §4.2: program-owned ground truth. Agents submit
// raw observations; the program dedups by content hash and canonical key,
// never the model. Task-state records link to knowledge nodes.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  KnowledgeEdgeKindSchema,
  KnowledgeNodeKindSchema,
  type KnowledgeEdgeKind,
  type KnowledgeGraph,
  type KnowledgeNode,
  type KnowledgeNodeKind,
} from "../mea/types.ts";
import { writeAtomic } from "../mea/types.ts";

export class KnowledgeStore {
  private graph: KnowledgeGraph | null = null;
  private readonly file: string;

  constructor(runDir: string, private readonly runId: string) {
    this.file = path.join(runDir, "state/graph/knowledge.json");
  }

  async load(): Promise<KnowledgeGraph> {
    if (this.graph) return this.graph;
    try {
      const parsed = JSON.parse(await fsp.readFile(this.file, "utf8")) as KnowledgeGraph;
      this.graph = parsed;
    } catch {
      this.graph = { run_id: this.runId, nodes: [], edges: [] };
    }
    return this.graph;
  }

  /** Dedup by content hash (goal §4.2): an identical node returns the existing id. */
  async addNode(
    kind: KnowledgeNodeKind,
    title: string,
    content?: string,
    meta?: Record<string, unknown>,
  ): Promise<{ node: KnowledgeNode; deduplicated: boolean }> {
    const graph = await this.load();
    const contentHash = content === undefined ? undefined : createHash("sha256").update(content).digest("hex");
    if (contentHash) {
      const existing = graph.nodes.find((n) => n.content_hash === contentHash);
      if (existing) return { node: existing, deduplicated: true };
    }
    const node: KnowledgeNode = {
      id: `k-${graph.nodes.length + 1}-${Math.random().toString(36).slice(2, 6)}`,
      kind: KnowledgeNodeKindSchema.parse(kind),
      title,
      content_hash: contentHash,
      created_at: new Date().toISOString(),
      meta,
    };
    graph.nodes.push(node);
    await this.save();
    return { node, deduplicated: false };
  }

  async addEdge(src: string, dst: string, kind: KnowledgeEdgeKind): Promise<void> {
    const graph = await this.load();
    graph.edges.push({ src, dst, kind: KnowledgeEdgeKindSchema.parse(kind) });
    await this.save();
  }

  async save(): Promise<void> {
    if (!this.graph) return;
    await writeAtomic(this.file, JSON.stringify(this.graph, null, 2) + "\n");
  }

  /** Persist an empty-but-valid graph at run creation. */
  static async initFile(runDir: string, runId: string): Promise<void> {
    const file = path.join(runDir, "state/graph/knowledge.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!fs.existsSync(file)) {
      await writeAtomic(file, JSON.stringify({ run_id: runId, nodes: [], edges: [] }, null, 2) + "\n");
    }
  }
}
