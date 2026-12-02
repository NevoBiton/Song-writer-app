import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Patch,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { eq } from 'drizzle-orm';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { DatabaseService } from '../database/database.service';
import { users } from '../db/schema';

interface JwtUser {
  id: string;
}

@Controller('admin')
@UseGuards(JwtAuthGuard)
export class AdminController {
  constructor(
    private readonly db: DatabaseService,
    private readonly config: ConfigService,
  ) {}

  private async assertAdmin(requesterId: string): Promise<void> {
    const adminEmail = this.config.get<string>('ADMIN_EMAIL');
    if (!adminEmail) throw new ForbiddenException('Admin access not configured');

    const [requester] = await this.db.db
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, requesterId));

    if (requester?.email !== adminEmail) {
      throw new ForbiddenException('Admin access required');
    }
  }

  /**
   * GET /api/admin/users
   * List all users with their agent access status.
   */
  @Get('users')
  async listUsers(@Req() req: { user: JwtUser }) {
    await this.assertAdmin(req.user.id);
    return this.db.db
      .select({
        id: users.id,
        email: users.email,
        username: users.username,
        agentEnabled: users.agentEnabled,
        createdAt: users.createdAt,
      })
      .from(users)
      .orderBy(users.createdAt);
  }

  /**
   * PATCH /api/admin/users/:id/agent
   * Enable or disable agent access for a specific user.
   * Body: { "enabled": true }
   */
  @Patch('users/:id/agent')
  async setAgentAccess(
    @Param('id') targetUserId: string,
    @Body() body: { enabled: boolean },
    @Req() req: { user: JwtUser },
  ) {
    await this.assertAdmin(req.user.id);

    const [updated] = await this.db.db
      .update(users)
      .set({ agentEnabled: body.enabled })
      .where(eq(users.id, targetUserId))
      .returning({
        id: users.id,
        email: users.email,
        username: users.username,
        agentEnabled: users.agentEnabled,
      });

    if (!updated) throw new NotFoundException('User not found');
    return updated;
  }
}
