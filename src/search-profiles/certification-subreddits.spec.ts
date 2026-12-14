import { withCertificationSubreddits } from './certification-subreddits'

describe('certification subreddits', () => {
  it('adds the groups the AI left out, once each', () => {
    const keywords = ['looking for pmp training', 'pmp exam preparation', 'looking for itil training', 'comptia exam preparation', 'looking for aws certification course', 'azure certification training', 'cisa exam preparation']
    expect(withCertificationSubreddits(['aws', 'comptia', 'projectmanagement'], keywords)).toEqual(
      ['aws', 'awscertifications', 'azurecertification', 'cisa', 'comptia', 'itil', 'pmp', 'projectmanagement'],
    )
  })

  it('leaves other businesses as they are', () => {
    const ai = ['webdev', 'forhire']
    expect(withCertificationSubreddits(ai, ['web development', 'seo services'])).toBe(ai)
    expect(withCertificationSubreddits(ai, ['hire aws developer', 'azure cloud migration'])).toBe(ai)
  })
})
