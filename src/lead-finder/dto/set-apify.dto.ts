import { IsBoolean } from 'class-validator'

export class SetApifyDto {
  // false = this account's Lead Finder uses only saved posts, never Apify
  @IsBoolean()
  useApify!: boolean
}
