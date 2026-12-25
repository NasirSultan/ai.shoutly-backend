import { Body, Controller, Get, Param, Patch, Post, Query, Req, UseGuards, ValidationPipe } from '@nestjs/common'
import { AuthGuard } from '../common/guards/auth.guard'
import { RolesGuard } from '../common/guards/roles.guard'
import { LeadFinderService } from './lead-finder.service'
import { FetchLeadsDto } from './dto/fetch-leads.dto'
import { ListLeadsDto } from './dto/list-leads.dto'
import { UpdateLeadDto } from './dto/update-lead.dto'
import { GenerateReplyDto } from './dto/generate-reply.dto'
import { LeadReplyService } from './lead-reply.service'
import { LeadFinderAutoSearchService } from './lead-finder-auto-search.service'
import { SetApifyDto } from './dto/set-apify.dto'
import { readApifySwitch, setApifySwitch } from './apify-switch'

@Controller('lead-finder')
@UseGuards(AuthGuard)
export class LeadFinderController {
  constructor(
    private readonly leadFinderService: LeadFinderService,
    private readonly leadReplyService: LeadReplyService,
    private readonly autoSearch: LeadFinderAutoSearchService,
  ) {}

  // "Get leads" for one search profile. Cache hit: ready now. Miss: returns job ids to poll.
  @Post('fetch')
  fetch(@Req() req, @Body(new ValidationPipe({ whitelist: true })) dto: FetchLeadsDto) {
    return this.leadFinderService.requestLeads(req.user, dto.profileId)
  }

  @Get('fetch/:jobId')
  fetchStatus(@Req() req, @Param('jobId') jobId: string, @Query('profileId') profileId: string) {
    return this.leadFinderService.getFetchStatus(req.user, jobId, profileId)
  }

  // Opening the leads also starts this 9 AM / 9 PM search for the user if it
  // hasn't reached them yet (autoSearchStarted: true; leads arrive in a minute or two).
  @Get('leads')
  async list(@Req() req, @Query(new ValidationPipe({ whitelist: true, transform: true })) query: ListLeadsDto) {
    const [leads, autoSearchStarted] = await Promise.all([
      this.leadFinderService.listLeads(req.user, query),
      this.autoSearch.ensureCurrentRun(req.user).catch(() => false),
    ])
    return { ...leads, autoSearchStarted }
  }

  @Patch('leads/:id')
  update(@Req() req, @Param('id') id: string, @Body(new ValidationPipe({ whitelist: true })) dto: UpdateLeadDto) {
    return this.leadFinderService.updateLead(req.user, id, dto)
  }

  // AI reply written as the user's business. Saved on the lead: asking again
  // returns the saved one unless `regenerate` is true.
  @Post('leads/:id/reply')
  reply(@Req() req, @Param('id') id: string, @Body(new ValidationPipe({ whitelist: true })) dto: GenerateReplyDto) {
    return this.leadReplyService.getOrCreateReply(req.user, id, dto.regenerate ?? false)
  }

  // Admin: whether this account's searches may call Apify (default true).
  // false = saved posts only, same search time.
  @Get('users/:userId/apify')
  @UseGuards(new RolesGuard(['SUPERADMIN']))
  apifySwitch(@Param('userId') userId: string) {
    return readApifySwitch(userId)
  }

  @Patch('users/:userId/apify')
  @UseGuards(new RolesGuard(['SUPERADMIN']))
  setApify(@Param('userId') userId: string, @Body(new ValidationPipe({ whitelist: true })) dto: SetApifyDto) {
    return setApifySwitch(userId, dto.useApify)
  }
}
