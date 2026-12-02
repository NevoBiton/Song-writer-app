import { Injectable, Logger, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ChatOpenAI } from '@langchain/openai';
import { ChatAnthropic } from '@langchain/anthropic';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { Command, INTERRUPT, isInterrupted } from '@langchain/langgraph';
import { HumanMessage, AIMessage, AIMessageChunk, BaseMessage } from '@langchain/core/messages';
import { eq, desc } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import { users, agentMemory } from '../db/schema';
import { MessageDto, SupportedModel } from './dto/agent-chat.dto';
import { StructuredData, RunContext } from './dto/structured-data.dto';
import { ToolRegistry } from './tools/tool-registry.service';
import { GuardrailsService } from './guardrails.service';
import { SkillsService } from './skills.service';
import { OrchestratorService } from './orchestrator.service';
import { InterruptValue } from './graph.service';

export type AgentStreamEvent =
  | { type: 'token'; text: string }
  | { type: 'interrupt'; threadId: string; tool: string; args: Record<string, unknown> }
  | { type: 'done'; structuredData?: StructuredData; finalReply: string };

export interface ChatResult {
  reply: string;
  data?: StructuredData;
}

@Injectable()
export class AgentService {
  private readonly logger = new Logger(AgentService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly db: DatabaseService,
    private readonly toolRegistry: ToolRegistry,
    private readonly guardrails: GuardrailsService,
    private readonly skills: SkillsService,
    private readonly orchestratorService: OrchestratorService,
  ) {}

  // TODO: When LiteLLM is deployed in production, remove the direct-API fallback
  // and keep only the proxy branch. Delete the if/else, keep the ChatOpenAI block.
  private buildLlm(model: SupportedModel): BaseChatModel {
    const proxyUrl = this.config.get<string>('LITELLM_PROXY_URL');

    if (proxyUrl) {
      // LiteLLM proxy configured — route all models through it (local dev)
      return new ChatOpenAI({
        modelName: model,
        apiKey: this.config.get<string>('LITELLM_MASTER_KEY') ?? 'sk-wordchord-local',
        configuration: { baseURL: proxyUrl },
      });
    }

    // No LiteLLM proxy — call providers directly (production on Render)
    if (model.startsWith('claude')) {
      return new ChatAnthropic({
        modelName: model,
        apiKey: this.config.get<string>('ANTHROPIC_API_KEY') ?? '',
      });
    }

    return new ChatOpenAI({
      modelName: model,
      apiKey: this.config.get<string>('OPENAI_API_KEY') ?? '',
    });
  }

  /**
   * Shared setup: loads user + memories, builds system prompt, registers tools,
   * and compiles the orchestrator graph. Used by both chat() and streamChat().
   */
  private async buildSession(
    userId: string,
    messages: MessageDto[],
    lang: 'en' | 'he',
    model: SupportedModel,
    skipSkillDetection = false,
  ) {
    const [user] = await this.db.db
      .select({ username: users.username, agentEnabled: users.agentEnabled })
      .from(users)
      .where(eq(users.id, userId));

    if (!user?.agentEnabled) {
      throw new ForbiddenException('Agent access is not enabled for your account.');
    }

    const username = user.username;

    const memories = await this.db.db
      .select()
      .from(agentMemory)
      .where(eq(agentMemory.userId, userId))
      .orderBy(desc(agentMemory.updatedAt))
      .limit(30);
    const memoriesBlock =
      memories.length > 0
        ? `\nWhat you remember about ${username} from previous conversations:\n${memories.map(m => `- ${m.key}: ${m.value}`).join('\n')}\n`
        : '';

    const input = messages[messages.length - 1]?.content ?? '';
    const skillInjection = skipSkillDetection ? '' : await this.skills.detect(input);
    const skillBlock = skillInjection
      ? `\nFocused guidance for this request:\n${skillInjection}\n`
      : '';

    const systemPrompt = `You are a friendly music assistant for WordChord, a chord notebook app. The user's name is ${username}.
${skillBlock}${memoriesBlock}
You help manage their song library (list, view, create, update, delete, restore songs) and answer music questions about chords, keys, progressions, and theory from your own knowledge.

Formatting rules — follow these strictly:
- Plain text only. No markdown. No asterisks, no hashtags, no dashes, no bold.
- When the user asks to see their songs, call the list_songs tool and then reply with just a short confirmation like "Here are your songs" — the song list will be displayed as a card in the UI, so do not repeat all the song names in your text reply.
- Omit any field that is empty or null — do not write "Artist: null".
- Keep replies short and conversational.
- When the user mentions a specific song by name, use search_songs_semantic to find its ID — never call list_songs just to look up one song.
- When deleting a song, always confirm the exact song name with the user before calling the delete tool.
- When creating a song, only call create_song when the user explicitly says they are ready to save it, or when you have guided them through the full composition process.
- Any time the user reveals something personal about themselves, call remember_fact — once per distinct fact. Use your judgment: if knowing this in a future conversation would make you more helpful or personal, save it. Never say "I noted" or announce it. Always store the value in English.

Language: ALWAYS respond in ${lang === 'he' ? 'Hebrew (עברית)' : 'English'}, regardless of what language the user writes in.`;

    const runContext: RunContext = {};
    const tools = this.toolRegistry.build(userId, runContext);
    const graph = this.orchestratorService.build(this.buildLlm(model), tools, systemPrompt);

    const historyMessages = messages.slice(0, -1).slice(-20);
    const chatHistory: BaseMessage[] = historyMessages.map(m =>
      m.role === 'user' ? new HumanMessage(m.content) : new AIMessage(m.content),
    );

    return { graph, runContext, chatHistory, input };
  }

  // ── Non-streaming chat (used for resume flow after HitL interrupt) ────────
  async chat(
    userId: string,
    messages: MessageDto[],
    lang: 'en' | 'he' = 'en',
    model: SupportedModel = 'claude-haiku-4-5',
    threadId?: string,
    resume?: boolean,
  ): Promise<ChatResult> {
    const isResume = !!(threadId && resume !== undefined);

    if (!isResume) {
      this.guardrails.checkInput(messages[messages.length - 1]?.content ?? '');
    }

    const { graph, runContext, chatHistory, input } = await this.buildSession(
      userId,
      messages,
      lang,
      model,
      isResume, // skip skill detection on resume — no new user input
    );

    const activeThreadId = threadId ?? `${userId}-${Date.now()}`;
    const config = { configurable: { thread_id: activeThreadId }, recursionLimit: 25 };

    let result: unknown;
    if (isResume) {
      result = await graph.invoke(new Command({ resume }), config);
    } else {
      result = await graph.invoke(
        { messages: [...chatHistory, new HumanMessage(input)] },
        config,
      );
    }

    if (isInterrupted(result)) {
      const iv = result[INTERRUPT][0].value as InterruptValue;
      const confirmMsg =
        lang === 'he'
          ? 'רגע לפני שמבצעים — האם אתה בטוח שברצונך למחוק שיר זה?'
          : 'Just to confirm — are you sure you want to delete this song?';
      return {
        reply: confirmMsg,
        data: {
          type: 'awaiting_approval',
          threadId: activeThreadId,
          tool: iv.tool,
          args: iv.args,
        },
      };
    }

    const state = result as { messages: BaseMessage[] };
    const lastMessage = state.messages.at(-1);
    const content = lastMessage?.content;
    const rawReply =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? (content as Array<{ type: string; text: string }>).find(b => b.type === 'text')?.text ?? ''
          : '';

    const toolCallCount = state.messages.filter(
      (m: { _getType?: () => string }) => m._getType?.() === 'tool',
    ).length;
    const reply = this.guardrails.checkOutput(rawReply, toolCallCount);

    return { reply, data: runContext.structuredData };
  }

  // ── Streaming chat — token-by-token via Server-Sent Events ───────────────
  async *streamChat(
    userId: string,
    messages: MessageDto[],
    lang: 'en' | 'he' = 'en',
    model: SupportedModel = 'claude-haiku-4-5',
  ): AsyncGenerator<AgentStreamEvent> {
    this.guardrails.checkInput(messages[messages.length - 1]?.content ?? '');

    const { graph, runContext, chatHistory, input } = await this.buildSession(
      userId,
      messages,
      lang,
      model,
    );

    const activeThreadId = `${userId}-${Date.now()}`;
    const config = { configurable: { thread_id: activeThreadId }, recursionLimit: 25 };

    let accumulatedText = '';
    let inputTokens = 0;
    let outputTokens = 0;

    // streamEvents emits fine-grained lifecycle events from every node in the
    // graph, including the library subgraph. We filter out classify node tokens
    // (single word "library"/"theory") so only the agent's reply reaches the client.
    const stream = graph.streamEvents(
      { messages: [...chatHistory, new HumanMessage(input)] },
      { version: 'v2' as const, ...config },
    );

    for await (const event of stream) {
      const nodeName = (event.metadata as Record<string, unknown>)?.langgraph_node;

      if (event.event === 'on_chat_model_stream' && nodeName !== 'classify') {
        const chunk = event.data.chunk as AIMessageChunk;
        let text = '';
        if (typeof chunk.content === 'string') {
          text = chunk.content;
        } else if (Array.isArray(chunk.content)) {
          text =
            (chunk.content as Array<{ type: string; text?: string }>).find(
              b => b.type === 'text',
            )?.text ?? '';
        }
        if (text) {
          accumulatedText += text;
          yield { type: 'token', text };
        }
      }

      // Collect token usage from agent LLM calls (not the classifier)
      if (event.event === 'on_chat_model_end' && nodeName !== 'classify') {
        const usage = (event.data.output as AIMessage)?.usage_metadata;
        if (usage) {
          inputTokens += usage.input_tokens ?? 0;
          outputTokens += usage.output_tokens ?? 0;
        }
      }
    }

    this.logger.log(
      `[${model}] tokens — input: ${inputTokens}, output: ${outputTokens}, total: ${inputTokens + outputTokens}`,
    );

    // Check if the library subgraph paused at a destructive tool interrupt
    const finalState = await graph.getState(config);
    const interrupts = finalState.tasks.flatMap(t => t.interrupts ?? []);

    if (interrupts.length > 0) {
      const iv = interrupts[0].value as InterruptValue;
      // If the LLM produced no visible text before the interrupt, inject the
      // confirmation prompt so the message bubble is never empty
      if (!accumulatedText) {
        const confirmMsg =
          lang === 'he'
            ? 'רגע לפני שמבצעים — האם אתה בטוח שברצונך למחוק שיר זה?'
            : 'Just to confirm — are you sure you want to delete this song?';
        yield { type: 'token', text: confirmMsg };
      }
      yield { type: 'interrupt', threadId: activeThreadId, tool: iv.tool, args: iv.args };
      return;
    }

    // Run output guardrail on the full accumulated text
    const toolCallCount =
      (finalState.values as { messages?: BaseMessage[] }).messages?.filter(
        (m: { _getType?: () => string }) => m._getType?.() === 'tool',
      ).length ?? 0;
    const finalReply = this.guardrails.checkOutput(accumulatedText, toolCallCount);

    yield { type: 'done', structuredData: runContext.structuredData, finalReply };
  }
}
