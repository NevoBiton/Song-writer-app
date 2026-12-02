import { Body, Controller, Post, Req, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AgentService, AgentStreamEvent } from './agent.service';
import { AgentChatDto } from './dto/agent-chat.dto';

interface JwtUser {
  id: string;
}

@Controller('agent')
@UseGuards(JwtAuthGuard)
export class AgentController {
  constructor(private readonly agentService: AgentService) {}

  /**
   * POST /api/agent/chat
   * Non-streaming: used for the resume flow after a HitL interrupt
   * (user clicked "Yes, delete" or "Cancel").
   */
  @Post('chat')
  async chat(@Body() dto: AgentChatDto, @Req() req: { user: JwtUser }) {
    return this.agentService.chat(
      req.user.id,
      dto.messages,
      dto.lang ?? 'en',
      dto.model ?? 'claude-haiku-4-5',
      dto.threadId,
      dto.resume,
    );
  }

  /**
   * POST /api/agent/chat/stream
   * Server-Sent Events: streams tokens as the agent generates them.
   * Emits three event types:
   *   { type: 'token',     text: string }                      — partial reply
   *   { type: 'interrupt', threadId, tool, args }              — HitL pause
   *   { type: 'done',      structuredData?, finalReply }       — stream complete
   */
  @Post('chat/stream')
  async stream(
    @Body() dto: AgentChatDto,
    @Req() req: { user: JwtUser },
    @Res() res: Response,
  ) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const send = (event: AgentStreamEvent) =>
      res.write(`data: ${JSON.stringify(event)}\n\n`);

    try {
      for await (const event of this.agentService.streamChat(
        req.user.id,
        dto.messages,
        dto.lang ?? 'en',
        dto.model ?? 'claude-haiku-4-5',
      )) {
        send(event);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'An error occurred';
      send({ type: 'done', finalReply: message });
    } finally {
      res.end();
    }
  }
}
