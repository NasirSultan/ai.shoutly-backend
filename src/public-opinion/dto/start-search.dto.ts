import { Type } from 'class-transformer'
import { ArrayMaxSize, IsArray, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator'

/** Empty body = the default search (DEFAULT_SEARCH). A new topic needs its own X queries or Reddit terms. */
export class StartSearchDto {
  /** What the posts are about, for the AI, e.g. "the BJP in Gujarat and its leaders" */
  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  topic?: string

  /** How many days back (1-30) */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(30)
  days?: number

  /** X search queries, one Apify run each (X search syntax, e.g. '("BJP Gujarat" OR Patel) lang:en') */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(4)
  @IsString({ each: true })
  @MaxLength(500, { each: true })
  xQueries?: string[]

  /** Reddit search terms, all in one Apify run */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  redditTerms?: string[]
}
