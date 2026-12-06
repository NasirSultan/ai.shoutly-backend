import { Type } from 'class-transformer'
import { IsEnum, IsIn, IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator'
import { FinderLeadStatus, LeadPlatform, LeadSentiment } from '@prisma/client'
import type { LocationFilter } from '../location'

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

  @IsOptional()
  @IsIn(['newest', 'score', 'nearest'])
  sort?: 'newest' | 'score' | 'nearest'

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number
}
