import { ArrayMaxSize, IsArray, IsOptional, IsString, MaxLength } from 'class-validator'
import { KEYWORD_MAX_LENGTH, USER_KEYWORD_MAX } from '../../website-watcher/website-watcher.util'

export class CreateDemoAccountDto {
  /** Who the demo is for, so the admin can tell accounts apart */
  @IsOptional()
  @IsString()
  @MaxLength(80)
  name?: string

  /** What the client sells; lead search uses these */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(USER_KEYWORD_MAX, { message: `You can have at most ${USER_KEYWORD_MAX} keywords.` })
  @IsString({ each: true })
  @MaxLength(KEYWORD_MAX_LENGTH, {
    each: true,
    message: `Each keyword can be at most ${KEYWORD_MAX_LENGTH} characters.`,
  })
  keywords?: string[]
}
