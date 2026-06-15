import type { ToolDefinition } from '../core/types.js';
import { logger } from '../core/logger.js';
import type { SubAgentManager } from '../core/sub-agent.js';

const SCOPE = 'subagent-tool';

export interface SubAgentToolContext {
  subAgentManager: SubAgentManager;
  workspaceId: string;
  notifySubAgentChange?: () => void;
}

export const subAgentToolDefinitions: ToolDefinition[] = [
  {
    name: 'subagent_create',
    description: 'Hire a new specialist on your team. Creates a human-like expert with a name, specialty, and professional background. Does NOT execute anything — use subagent_dispatch to assign work. Check available models in the system prompt.',
    parameters: {
      type: 'object',
      properties: {
        first_name: { type: 'string', description: 'Specialist first name (e.g. "María")' },
        last_name: { type: 'string', description: 'Specialist last name (e.g. "García")' },
        specialty: { type: 'string', description: 'Their area of expertise (e.g. "Corporate tax law", "DevOps automation")' },
        professional_background: { type: 'string', description: 'Professional history: years of experience, past roles, notable achievements, working style' },
        description: { type: 'string', description: 'Short role summary for your team roster (one line)' },
        system_prompt: { type: 'string', description: 'Additional task-specific instructions beyond their persona' },
        model: { type: 'string', description: 'Model ID (optional). Check Available Models section.' },
      },
      required: ['first_name', 'last_name', 'specialty', 'professional_background', 'description'],
    },
  },
  {
    name: 'subagent_dispatch',
    description: 'Dispatch one or more tasks to sub-agents for parallel execution. All tasks run concurrently. You MUST wait for the results — they will be injected into your next turn automatically. Always notify the user that you are delegating work before calling this.',
    parameters: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          description: 'Array of tasks to dispatch',
          items: {
            type: 'object',
            properties: {
              agent_id: { type: 'string', description: 'ID of an existing sub-agent' },
              task: { type: 'string', description: 'Task description to execute' },
            },
            required: ['agent_id', 'task'],
          },
        },
      },
      required: ['tasks'],
    },
  },
  {
    name: 'subagent_list',
    description: 'List all sub-agents and their status.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'subagent_remove',
    description: 'Remove a sub-agent by ID.',
    parameters: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'ID of the sub-agent to remove' },
      },
      required: ['agent_id'],
    },
  },
];

export interface SubAgentDispatchResult {
  dispatched: boolean;
  taskResults?: Array<{ agentId: string; agentName: string; task: string; result: string; status: string }>;
}

export async function handleSubAgentTool(
  name: string,
  args: Record<string, unknown>,
  context: SubAgentToolContext,
): Promise<string> {
  try {
    switch (name) {
      case 'subagent_create': {
        const firstName = String(args.first_name ?? '').trim();
        const lastName = String(args.last_name ?? '').trim();
        const specialty = String(args.specialty ?? '').trim();
        const professionalBackground = String(args.professional_background ?? '').trim();
        const description = String(args.description ?? specialty).trim();
        if (!firstName || !lastName || !specialty || !professionalBackground) {
          return JSON.stringify({ ok: false, error: 'first_name, last_name, specialty, and professional_background are required' });
        }
        const displayName = `${firstName} ${lastName}`;
        const agent = await context.subAgentManager.create({
          name: displayName,
          firstName,
          lastName,
          specialty,
          professionalBackground,
          description,
          systemPrompt: (args.system_prompt as string) || '',
          model: args.model as string | undefined,
          createdBy: 'main-agent',
          workspaceId: context.workspaceId,
        });
        context.notifySubAgentChange?.();
        return JSON.stringify({
          ok: true,
          agentId: agent.config.id,
          name: displayName,
          specialty,
          model: agent.config.model || 'default',
          status: 'created',
        });
      }

      case 'subagent_delete': {
        if (!args.agent_id) {
          return JSON.stringify({ ok: false, error: 'agent_id is required' });
        }
        const deleted = await context.subAgentManager.remove(args.agent_id as string, context.workspaceId);
        if (deleted) context.notifySubAgentChange?.();
        return JSON.stringify({ ok: deleted, message: deleted ? 'Deleted' : 'Not found or does not belong to you' });
      }

      case 'subagent_dispatch': {
        const tasks = args.tasks as Array<{ agent_id: string; task: string }>;
        if (!tasks || tasks.length === 0) {
          return JSON.stringify({ ok: false, error: 'No tasks provided' });
        }

        // Check if fields are defined
        if (!tasks.every(t => t.agent_id)) {
          return JSON.stringify({ ok: false, error: 'agent_id is required' });
        }

        if (!tasks.every(t => t.task)) {
          return JSON.stringify({ ok: false, error: 'task is required' });
        }

        for (const t of tasks) {
          const agent = context.subAgentManager.get(t.agent_id, context.workspaceId);
          if (!agent) {
            return JSON.stringify({ ok: false, error: `Sub-agent ${t.agent_id} not found` });
          }
        }

        logger.info(SCOPE, `Dispatching ${tasks.length} sub-agent task(s) in parallel`);

        const promises = tasks.map(async (t) => {
          const agent = context.subAgentManager.get(t.agent_id, context.workspaceId)!;
          const agentName = agent.config.name;
          try {
            const result = await context.subAgentManager.runTask(t.agent_id, t.task, context.workspaceId);
            const updatedAgent = context.subAgentManager.get(t.agent_id, context.workspaceId);
            const status = updatedAgent?.config.status === 'failed' ? 'failed' as const : 'completed' as const;
            return { agentId: t.agent_id, agentName, task: t.task, result, status };
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return { agentId: t.agent_id, agentName, task: t.task, result: `Error: ${msg}`, status: 'failed' as const };
          }
        });

        const results = await Promise.all(promises);
        logger.info(SCOPE, `All ${results.length} sub-agent task(s) completed`);

        return JSON.stringify({ ok: true, dispatched: true, results });
      }

      case 'subagent_list': {
        const agents = context.subAgentManager.list(context.workspaceId).map(a => ({
          id: a.id,
          name: a.name,
          firstName: a.firstName,
          lastName: a.lastName,
          specialty: a.specialty,
          professionalBackground: a.professionalBackground,
          description: a.description,
          model: a.model,
          status: a.status,
          lastRunAt: a.lastRunAt,
        }));
        return JSON.stringify({ ok: true, agents });
      }

      case 'subagent_remove': {
        if (!args.agent_id) {
          return JSON.stringify({ ok: false, error: 'agent_id is required' });
        }
        const removed = await context.subAgentManager.remove(args.agent_id as string, context.workspaceId);
        if (removed) context.notifySubAgentChange?.();
        return JSON.stringify({ ok: removed, message: removed ? 'Removed' : 'Not found' });
      }

      default:
        return JSON.stringify({ ok: false, error: `Unknown subagent tool: ${name}` });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error(SCOPE, `${name} failed: ${msg}`);
    return JSON.stringify({ ok: false, error: msg });
  }
}
