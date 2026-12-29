import { Type } from 'class-transformer'
import { IsIn, IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator'
import { PLATFORMS, SPEAKERS, VIEWS } from '../public-opinion.core'

export class ListPostsDto {
  @IsOptional()
  @IsIn(VIEWS)
  view?: (typeof VIEWS)[number]

  @IsOptional()
  @IsIn(SPEAKERS)
  speaker?: (typeof SPEAKERS)[number]

  @IsOptional()
  @IsString()
  @MaxLength(60)
  subject?: string

  @IsOptional()
  @IsIn(PLATFORMS)
  platform?: (typeof PLATFORMS)[number]

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number
}

export class PageDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number
}
