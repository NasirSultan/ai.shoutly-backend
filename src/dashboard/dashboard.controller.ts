import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common'
import { DashboardService } from './dashboard.service'
import { DashboardLeadsService } from './dashboard-leads.service'
import { AuthGuard } from '../common/guards/auth.guard'

@Controller('dashboard')
export class DashboardController {
  constructor(
    private readonly dashboardService: DashboardService,
    private readonly dashboardLeadsService: DashboardLeadsService
  ) {}

  @UseGuards(AuthGuard)
  @Get()
  async getOverview(@Req() req) {
    return this.dashboardService.getOverview(req.user.id)
  }

  // Lead Finder section: counts, this week's chart, search state, top leads.
  @UseGuards(AuthGuard)
  @Get('leads')
  async getLeads(@Req() req) {
    return this.dashboardLeadsService.getLeads(req.user)
  }

  // Summary + current week + current month.
  @UseGuards(AuthGuard)
  @Get('autopilot')
  async getAutopilot(@Req() req) {
    return this.dashboardService.getAutopilot(req.user.id)
  }

  // Older periods: ?period=week|month&offset=1 (1 = last week/month).
  @UseGuards(AuthGuard)
  @Get('autopilot/history')
  async getAutopilotHistory(
    @Req() req,
    @Query('period') period: string,
    @Query('offset') offset: string
  ) {
    return this.dashboardService.getAutopilotHistory(req.user.id, period, offset)
  }
}
