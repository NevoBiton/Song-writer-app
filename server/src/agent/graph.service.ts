import { Injectable, Logger } from '@nestjs/common';
import {
  StateGraph,
  MessagesAnnotation,
  interrupt,
  START,
} from '@langchain/langgraph';
import { toolsCondition } from '@langchain/langgraph/prebuilt';
import { AIMessage, ToolMessage, SystemMessage } from '@langchain/core/messages';
import { DynamicStructuredTool } from '@langchain/core/tools';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';

/** Tools that require explicit user confirmation before execution. */
export const DESTRUCTIVE_TOOLS = new Set(['delete_song']);

/** Shape of the value passed to interrupt() — surfaced to the client. */
export interface InterruptValue {
  tool: string;
  args: Record<string, unknown>;
}

@Injectable()
export class GraphService {
  private readonly logger = new Logger(GraphService.name);

  /**
   * Builds the LibraryAgent subgraph — a ReAct loop with CRUD tools and HitL.
   *
   * Intentionally compiled WITHOUT a MemorySaver: the parent OrchestratorService
   * owns the single MemorySaver, so all state (including interrupt checkpoints)
   * is persisted there under the shared thread_id.
   *
   * Production hardening:
   *  - Retry: LLM calls are wrapped with .withRetry() — up to 3 attempts with
   *    exponential backoff on 429 / 5xx responses.
   *  - Prompt caching: system message uses an Anthropic cache_control content
   *    block so the static prefix is cached for 5 minutes, cutting ~80% of
   *    input tokens on follow-up messages in the same session.
   */
  build(llm: BaseChatModel, tools: DynamicStructuredTool[], systemPrompt: string) {
    const logger = this.logger;
    const toolsMap = new Map(tools.map(t => [t.name, t]));

    // Retry wrapper — handles transient 429/5xx from the LLM provider
    const llmWithTools = llm
      .bindTools!(tools)
      .withRetry({
        stopAfterAttempt: 3,
        onFailedAttempt: (err: Error) =>
          logger.warn(`LibraryAgent LLM retry — ${err.message}`),
      });

    // Static system prompt as a cacheable content block.
    // Anthropic stores this prefix server-side for 5 minutes; subsequent
    // requests that share the same prefix are served from cache.
    const systemMessage = new SystemMessage({
      content: [
        {
          type: 'text',
          text: systemPrompt,
          cache_control: { type: 'ephemeral' },
        } as { type: string; text: string; cache_control: { type: string } },
      ],
    });

    // ── Agent node — LLM decides what to do next ─────────────────────────────
    const agentNode = async (state: typeof MessagesAnnotation.State) => {
      const response = await llmWithTools.invoke([systemMessage, ...state.messages]);
      return { messages: [response] };
    };

    // ── Tools node — executes tool calls; interrupts on destructive ones ──────
    const toolsNode = async (state: typeof MessagesAnnotation.State) => {
      const lastMessage = state.messages.at(-1) as AIMessage;
      const toolCalls = lastMessage.tool_calls ?? [];
      const results: ToolMessage[] = [];

      for (const call of toolCalls) {
        // Pause the graph — requires explicit user confirmation to proceed
        if (DESTRUCTIVE_TOOLS.has(call.name)) {
          const confirmed = interrupt<InterruptValue, boolean>({
            tool: call.name,
            args: call.args as Record<string, unknown>,
          });

          if (!confirmed) {
            results.push(
              new ToolMessage({ tool_call_id: call.id!, content: 'Action cancelled by user.' }),
            );
            continue;
          }
        }

        const tool = toolsMap.get(call.name);
        if (!tool) {
          results.push(
            new ToolMessage({ tool_call_id: call.id!, content: `Unknown tool: ${call.name}` }),
          );
          continue;
        }

        try {
          const output = await tool.invoke(call.args as Record<string, unknown>);
          results.push(
            new ToolMessage({
              tool_call_id: call.id!,
              content: typeof output === 'string' ? output : JSON.stringify(output),
            }),
          );
        } catch (err) {
          results.push(
            new ToolMessage({
              tool_call_id: call.id!,
              content: `Tool error: ${(err as Error).message}`,
            }),
          );
        }
      }

      return { messages: results };
    };

    // Compile WITHOUT checkpointer — parent OrchestratorService owns it
    return new StateGraph(MessagesAnnotation)
      .addNode('agent', agentNode)
      .addNode('tools', toolsNode)
      .addEdge(START, 'agent')
      .addConditionalEdges('agent', toolsCondition)
      .addEdge('tools', 'agent')
      .compile();
  }
}
