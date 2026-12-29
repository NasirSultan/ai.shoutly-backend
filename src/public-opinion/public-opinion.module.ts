import { Module } from '@nestjs/common'
import { AuthModule } from '../auth/auth.module'
import { PublicOpinionController } from './public-opinion.controller'
import { PublicOpinionService } from './public-opinion.service'

// Public opinion: public X and Reddit posts about a topic, labelled by AI.
@Module({
  imports: [AuthModule],
  controllers: [PublicOpinionController],
  providers: [PublicOpinionService],
})
export class PublicOpinionModule {}
