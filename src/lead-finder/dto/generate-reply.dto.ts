import { IsBoolean, IsOptional } from 'class-validator'

export class GenerateReplyDto {
  /** true writes a new reply even if one is saved */
  @IsOptional()
  @IsBoolean()
  regenerate?: boolean
}
