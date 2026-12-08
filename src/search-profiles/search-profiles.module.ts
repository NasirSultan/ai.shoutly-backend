import { Module } from '@nestjs/common'
import { AuthModule } from '../auth/auth.module'
import { RedisModule } from '../common/redis/redis.module'
import { AiUsageLogModule } from '../ai-usage/ai-usage-log.module'
import { ApifyModule } from '../lib/apify/apify.module'
import { RedditSource } from '../lead-finder/sources/reddit.source'
import { SearchProfilesController } from './search-profiles.controller'
import { SearchProfilesService } from './search-profiles.service'

@Module({
  // ApifyModule + RedditSource: ranks local subreddits by member count when a location is set.
  imports: [AuthModule, RedisModule, AiUsageLogModule, ApifyModule],
  controllers: [SearchProfilesController],
  providers: [SearchProfilesService, RedditSource],
  // Used by the automatic lead search to rebuild each user's profile first.
  exports: [SearchProfilesService],
})
export class SearchProfilesModule {}
