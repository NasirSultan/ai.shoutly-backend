import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post, Query, Req, UseGuards, ValidationPipe } from '@nestjs/common'
import { AuthGuard } from '../common/guards/auth.guard'
import { RolesGuard } from '../common/guards/roles.guard'
import { ListPostsDto, PageDto } from './dto/list-posts.dto'
import { StartSearchDto } from './dto/start-search.dto'
import { GenerateReplyDto } from '../lead-finder/dto/generate-reply.dto'
import { PublicOpinionReplyService } from './public-opinion-reply.service'
import { PublicOpinionService } from './public-opinion.service'

// What people say in public (X, Reddit, Facebook, LinkedIn) about a topic, labelled negative,
// neutral or positive. Only political users (POLITICAL_USER) and admins; only
// admins delete a search. Each search costs Apify and DeepSeek credit.
@Controller('public-opinion')
@UseGuards(AuthGuard, new RolesGuard(['SUPERADMIN', 'POLITICAL_USER']))
export class PublicOpinionController {
  constructor(
    private readonly publicOpinion: PublicOpinionService,
    private readonly replies: PublicOpinionReplyService,
  ) {}

  // Starts a search in the background; poll GET searches/:id until status is DONE or FAILED.
  @Post('searches')
  start(@Req() req, @Body(new ValidationPipe({ whitelist: true, transform: true })) dto: StartSearchDto) {
    return this.publicOpinion.start(req.user.id, dto)
  }

  @Get('searches')
  list(@Query(new ValidationPipe({ whitelist: true, transform: true })) query: PageDto) {
    return this.publicOpinion.list(query.page)
  }

  // Before ':id', so "latest" isn't read as an id.
  @Get('searches/latest')
  latest() {
    return this.publicOpinion.latest()
  }

  @Get('searches/:id')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.publicOpinion.get(id)
  }

  @Get('searches/:id/posts')
  posts(@Req() req, @Param('id', ParseUUIDPipe) id: string, @Query(new ValidationPipe({ whitelist: true, transform: true })) query: ListPostsDto) {
    return this.publicOpinion.posts(id, query, req.user.id)
  }

  // AI draft the user edits and posts by hand. Saved per user: asking again
  // returns the saved one unless `regenerate` is true.
  @Post('posts/:postId/reply')
  reply(@Req() req, @Param('postId', ParseUUIDPipe) postId: string, @Body(new ValidationPipe({ whitelist: true })) dto: GenerateReplyDto) {
    return this.replies.getOrCreate(req.user.id, postId, dto.regenerate ?? false)
  }

  @Delete('searches/:id')
  @UseGuards(new RolesGuard(['SUPERADMIN']))
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.publicOpinion.remove(id)
  }
}
