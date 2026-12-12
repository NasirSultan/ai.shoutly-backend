import { Type } from 'class-transformer'
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator'

export class ListDemoAccountsDto {
  @IsOptional()
  @IsIn(['ACTIVE', 'EXPIRED'])
  status?: 'ACTIVE' | 'EXPIRED'

  @IsOptional()
  @IsIn(['PENDING', 'DONE'])
  searchStatus?: 'PENDING' | 'DONE'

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
  limit?: number
}
