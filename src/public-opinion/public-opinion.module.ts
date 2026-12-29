import { Module } from '@nestjs/common'
import { AuthModule } from '../auth/auth.module'
import { PublicOpinionController } from './public-opinion.controller'
import { AiUsageLogService } from '../ai-usage/ai-usage-log.service'
import { PublicOpinionReplyService } from './public-opinion-reply.service'
import { PublicOpinionService } from './public-opinion.service'

// Public opinion: public X, Reddit, Facebook and LinkedIn posts about a topic, labelled by AI.
@Module({
  imports: [AuthModule],
  controllers: [PublicOpinionController],
  providers: [PublicOpinionService, PublicOpinionReplyService, AiUsageLogService],
})
export class PublicOpinionModule {}
