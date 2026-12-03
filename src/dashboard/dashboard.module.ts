import { Module } from '@nestjs/common'
import { DashboardService } from './dashboard.service'
import { DashboardController } from './dashboard.controller'
import { AccountsStatusController } from './accounts-status.controller'
import { DashboardLeadsService } from './dashboard-leads.service'
import { AuthModule } from '../auth/auth.module'
import { RedisModule } from '../common/redis/redis.module'

@Module({
  imports: [AuthModule, RedisModule],
  providers: [DashboardService, DashboardLeadsService],
  controllers: [DashboardController, AccountsStatusController]
})
export class DashboardModule {}
