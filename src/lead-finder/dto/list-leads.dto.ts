import { Type } from 'class-transformer'
import { IsEnum, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min } from 'class-validator'
import { FinderLeadStatus, LeadPlatform, LeadSentiment } from '@prisma/client'
import type { LocationFilter } from '../location'
import { DATE_FILTERS, DateFilter } from '../date-filter'
import { MAX_SEARCH_CHARS } from '../search'

export class ListLeadsDto {
  @IsOptional()
  @IsEnum(FinderLeadStatus)
  status?: FinderLeadStatus

  @IsOptional()
  @IsEnum(LeadPlatform)
  platform?: LeadPlatform

  @IsOptional()
  @IsEnum(LeadSentiment)
  sentiment?: LeadSentiment

  @IsOptional()
  @IsUUID()
  profileId?: string

  /** nearby / state / country: leads at least that close; unknown: no place found; all: no filter */
  @IsOptional()
  @IsIn(['nearby', 'state', 'country', 'unknown', 'all'])
  location?: LocationFilter

  /** hide (default): leave possible spam out; only: show only possible spam */
  @IsOptional()
  @IsIn(['hide', 'only'])
  spam?: 'hide' | 'only'

  /** Words to find in the post (title, text, author, summary, need, where posted); all must match */
  @IsOptional()
  @IsString()
  @MaxLength(MAX_SEARCH_CHARS)
  search?: string

  /** By the day the lead was found (IST). custom uses `from` / `to`. */
  @IsOptional()
  @IsIn([...DATE_FILTERS])
  date?: DateFilter

  /** Custom range start, YYYY-MM-DD, included */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be YYYY-MM-DD' })
  from?: string

  /** Custom range end, YYYY-MM-DD, included */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be YYYY-MM-DD' })
  to?: string

  @IsOptional()
  @IsIn(['newest', 'score', 'nearest'])
  sort?: 'newest' | 'score' | 'nearest'

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number

  /** Still accepted so older apps don't fail, but ignored: every page has 10 leads. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number
}
