import { Injectable, Logger } from '@nestjs/common';
import {
  StateGraph,
  MessagesAnnotation,
  Annotation,
  MemorySaver,
  START,
  END,
} from '@langchain/langgraph';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { DynamicStructuredTool } from '@langchain/core/tools';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { GraphService } from './graph.service';

/**
 * Orchestrator state extends MessagesAnnotation with an intent field.
 * The intent is set by the classify node and read by the conditional edge
 * to route to the correct sub-agent.
 */
const OrchestratorAnnotation = Annotation.Root({
  ...MessagesAnnotation.spec,
  intent: Annotation<string>({
    reducer: (_, v) => v,
    default: () => '',
  }),
});

@Injectable()
export class OrchestratorService {
  private readonly logger = new Logger(OrchestratorService.name);

  /**
   * Single MemorySaver shared across all users, keyed by thread_id.
   * Lives here (not in GraphService) so the full orchestrator state —
   * including HitL interrupt checkpoints from the library subgraph — is
   * persisted in one place.
   */
  private readonly checkpointer = new MemorySaver();

  constructor(private readonly graphService: GraphService) {}

  /**
   * Builds the multi-agent orchestrator graph:
   *
   *   START → classify → (route) → library subgraph → END
   *                              → theory node     → END
   *
   * library = LibraryAgent (ReAct loop, all CRUD tools, HitL interrupt)
   * theory  = MusicTheoryAgent (no tools, focused music knowledge prompt)
   *
   * Routing decision: "theory" only when the message is a pure music theory
   * question with no involvement of the user's personal song library.
   * Everything else — including ambiguous or mixed requests — goes to the
   * LibraryAgent, which also has music knowledge built into its system prompt.
   */
  build(
    llm: BaseChatModel,
    tools: DynamicStructuredTool[],
    librarySystemPrompt: string,
  ) {
    const logger = this.logger;

    // ── LibraryAgent subgraph ─────────────────────────────────────────────
    // Compiled without its own MemorySaver — this orchestrator owns it.
    const librarySubgraph = this.graphService.build(llm, tools, librarySystemPrompt);

    // ── Classify node ─────────────────────────────────────────────────────
    // A single cheap LLM call that outputs one word: "library" or "theory".
    // The classify node's tokens are filtered out in streamEvents so the
    // user never sees the routing decision.
    const classifyNode = async (state: typeof OrchestratorAnnotation.State) => {
      const userMessages = state.messages.filter(
        (m: { _getType?: () => string }) => m._getType?.() === 'human',
      );
      const lastUserMsg = userMessages[userMessages.length - 1];
      const userText =
        typeof lastUserMsg?.content === 'string' ? lastUserMsg.content : '';

      const response = await llm.invoke([
        new SystemMessage(
          `You are a router for a music app assistant. Classify the user message intent with ONE word only.

"theory"  — pure music theory question: chords, scales, keys, intervals, progressions, transposing — with NO mention of the user's personal songs or library.
"library" — anything involving the user's songs: list, create, update, delete, restore, find a song. Use "library" when unsure or when the request mixes both topics.

Reply with ONLY the word: library  OR  theory`,
        ),
        new HumanMessage(userText),
      ]);

      const raw = typeof response.content === 'string' ? response.content : '';
      const intent = raw.trim().toLowerCase().includes('theory') ? 'theory' : 'library';
      logger.debug(`Classified intent="${intent}" for: "${userText.slice(0, 80)}"`);
      return { intent };
    };

    // ── MusicTheoryAgent node ─────────────────────────────────────────────
    // No tools — just the LLM with a focused music theory system prompt.
    // Uses cache_control so the static prefix is cached by Anthropic.
    const theorySystemMessage = new SystemMessage({
      content: [
        {
          type: 'text',
          text: `You are a music theory expert for WordChord, a chord notebook app.
Answer questions about chords, scales, keys, intervals, chord progressions, transposition, and music theory concepts.
Plain text only. No markdown, no asterisks, no hashtags, no bold. Keep answers educational but concise.`,
          cache_control: { type: 'ephemeral' },
        } as { type: string; text: string; cache_control: { type: string } },
      ],
    });

    const theoryNode = async (state: typeof OrchestratorAnnotation.State) => {
      const response = await llm
        .withRetry({
          stopAfterAttempt: 3,
          onFailedAttempt: (err: Error) =>
            logger.warn(`MusicTheoryAgent LLM retry — ${err.message}`),
        })
        .invoke([theorySystemMessage, ...state.messages]);
      return { messages: [response] };
    };

    // ── Routing function ──────────────────────────────────────────────────
    const routeByIntent = (state: typeof OrchestratorAnnotation.State): string =>
      state.intent === 'theory' ? 'theory' : 'library';

    // ── Compile orchestrator ──────────────────────────────────────────────
    return new StateGraph(OrchestratorAnnotation)
      .addNode('classify', classifyNode)
      .addNode('library', librarySubgraph)
      .addNode('theory', theoryNode)
      .addEdge(START, 'classify')
      .addConditionalEdges('classify', routeByIntent, {
        library: 'library',
        theory: 'theory',
      })
      .addEdge('library', END)
      .addEdge('theory', END)
      .compile({ checkpointer: this.checkpointer });
  }
}
