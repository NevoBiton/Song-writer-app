import { Controller, Get } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/**
 * Serves the Google A2A Agent Card at /.well-known/agent.json.
 *
 * The Agent-to-Agent (A2A) protocol (Google, 2025) uses this well-known
 * endpoint so other agents can discover WordChord's capabilities, skills,
 * and how to call it without reading source code or docs.
 *
 * This controller is excluded from the global /api prefix in main.ts so the
 * JSON is served at the standard /.well-known/agent.json path.
 */
@Controller('.well-known')
export class WellKnownController {
  constructor(private readonly config: ConfigService) {}

  @Get('agent.json')
  agentCard() {
    const baseUrl =
      this.config.get<string>('APP_URL') ?? 'http://localhost:3001';

    return {
      name: 'WordChord Agent',
      description:
        'AI music assistant that manages personal chord notebooks and answers music theory questions. Supports song library CRUD operations and in-depth music theory Q&A.',
      url: baseUrl,
      version: '1.0.0',
      documentationUrl: `${baseUrl}/api/docs`,
      skills: [
        {
          id: 'library',
          name: 'Song Library',
          description:
            "Create, read, update, delete, and restore songs in the user's personal chord notebook. Supports semantic search by song name or description.",
          tags: ['songs', 'library', 'chords', 'CRUD', 'search'],
        },
        {
          id: 'theory',
          name: 'Music Theory',
          description:
            'Answer questions about chords, scales, keys, intervals, chord progressions, transposition, and music theory concepts.',
          tags: ['music-theory', 'chords', 'scales', 'progressions', 'keys'],
        },
      ],
      capabilities: {
        streaming: true,
        humanInTheLoop: true,
        multiAgent: true,
        authentication: 'bearer',
        languages: ['en', 'he'],
      },
      endpoints: {
        chat: '/api/agent/chat',
        stream: '/api/agent/chat/stream',
      },
    };
  }
}
