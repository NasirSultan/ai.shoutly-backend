import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator'
import { DESCRIPTION_MAX_LENGTH, DESCRIPTION_MIN_LENGTH } from '../../website-watcher/dto/describe-business.dto'

// Send one of the two: the client's website, or what the client does in words.
export class AnalyseBusinessDto {
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  website?: string

  @IsOptional()
  @IsString()
  @MinLength(DESCRIPTION_MIN_LENGTH, {
    message: `Describe the business in at least ${DESCRIPTION_MIN_LENGTH} characters.`,
  })
  @MaxLength(DESCRIPTION_MAX_LENGTH, {
    message: `Keep the description under ${DESCRIPTION_MAX_LENGTH} characters.`,
  })
  description?: string
}
