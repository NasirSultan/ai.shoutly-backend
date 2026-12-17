import { LEADS_PAGE_SIZE, leadsPage, leadsPageSkip } from './pagination'

describe('lead list pages', () => {
  it('is always 10 leads per page', () => {
    expect(LEADS_PAGE_SIZE).toBe(10)
    expect(leadsPage(1, 35).pageSize).toBe(10)
  })

  it('counts the pages', () => {
    expect(leadsPage(1, 0).totalPages).toBe(0)
    expect(leadsPage(1, 10).totalPages).toBe(1)
    expect(leadsPage(1, 11).totalPages).toBe(2)
    expect(leadsPage(1, 35).totalPages).toBe(4)
  })

  it('says whether there is a next and a previous page', () => {
    expect(leadsPage(1, 35)).toMatchObject({ hasPrevPage: false, hasNextPage: true })
    expect(leadsPage(2, 35)).toMatchObject({ hasPrevPage: true, hasNextPage: true })
    expect(leadsPage(4, 35)).toMatchObject({ hasPrevPage: true, hasNextPage: false })
    expect(leadsPage(1, 0)).toMatchObject({ hasPrevPage: false, hasNextPage: false })
  })

  it('allows a page past the end (no next page)', () => {
    expect(leadsPage(9, 35)).toMatchObject({ page: 9, totalPages: 4, hasNextPage: false, hasPrevPage: true })
  })

  it('starts at page 1 when no page is given', () => {
    expect(leadsPage(undefined, 35).page).toBe(1)
    expect(leadsPageSkip(undefined)).toBe(0)
  })

  it('skips 10 leads per page', () => {
    expect(leadsPageSkip(1)).toBe(0)
    expect(leadsPageSkip(2)).toBe(10)
    expect(leadsPageSkip(4)).toBe(30)
  })
})
