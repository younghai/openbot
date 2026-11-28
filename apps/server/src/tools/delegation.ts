import { registerTool, type ToolContext } from "./gateway.js";

// ---------------------------------------------------------------- delegation (peer bots + subagents)

export type DelegationRunner = (
  ctx: ToolContext,
  args: Record<string, unknown>,
  kind: "bot" | "subagent"
) => Promise<string>;

let delegationRunner: DelegationRunner | null = null;

export function setDelegationRunner(runner: DelegationRunner): void {
  delegationRunner = runner;
}

registerTool({
  name: "bot.delegate",
  description: "Delegate a task to a peer bot by name. The peer runs to completion in its own conversation and its final answer is returned.",
  parameters: {
    type: "object",
    properties: {
      bot: { type: "string", description: "peer bot name (optional if the task names it)" },
      task: { type: "string", description: "task description for the peer" },
    },
    required: ["task"],
  },
  internal: true,
  async execute(ctx, args) {
    if (!delegationRunner) throw new Error("delegation runner not wired");
    return { result: await delegationRunner(ctx, args, "bot") };
  },
});

registerTool({
  name: "subagent.run",
  description: "Spawn a short-lived subagent with a fresh context to complete a one-off task, returning its final answer.",
  parameters: {
    type: "object",
    properties: {
      task: { type: "string", description: "self-contained task for the subagent" },
      persona: { type: "string", description: "optional persona/system prompt override" },
    },
    required: ["task"],
  },
  internal: true,
  async execute(ctx, args) {
    if (!delegationRunner) throw new Error("delegation runner not wired");
    return { result: await delegationRunner(ctx, args, "subagent") };
  },
});
