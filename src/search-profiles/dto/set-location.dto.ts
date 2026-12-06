import { IsEnum, IsOptional, IsString, MaxLength } from 'class-validator'
import { LeadArea } from '@prisma/client'

/** PUT /search-profiles/auto/location: where the business is and how far it serves. */
export class SetLocationDto {
  @IsEnum(LeadArea)
  area!: LeadArea

  @IsOptional()
  @IsString()
  @MaxLength(80)
  country?: string

  @IsOptional()
  @IsString()
  @MaxLength(80)
  state?: string

  @IsOptional()
  @IsString()
  @MaxLength(80)
  city?: string
}
