import { cleanTextFields, cutText, dropBrokenChars } from './ai-text'
import { buildPostsBlock, escapePostText } from '../lead-finder/lead-classifier.service'

const halfEmoji = '😀'.slice(0, 1) // the first half of a surrogate pair

describe('text sent to the AI', () => {
  it('never cuts an emoji in half', () => {
    expect(cutText('ab😀', 3)).toBe('ab')
    expect(cutText('ab😀', 4)).toBe('ab😀')
    expect(cutText('नमस्ते yoga 🧘‍♀️', 100)).toBe('नमस्ते yoga 🧘‍♀️')
  })

  it('drops broken halves from scraped text, keeps the rest', () => {
    expect(dropBrokenChars(`hi${halfEmoji} there ${'😀'.slice(1)}!`)).toBe('hi there !')
    expect(escapePostText(`<b>${halfEmoji}ok</b>`)).toBe('‹b›ok‹/b›')
  })

  it('a post cut at an emoji gives valid JSON for the API', () => {
    const body = 'x'.repeat(9) + '😀 rest'
    const block = buildPostsBlock([{ platform: 'LINKEDIN', source: null, title: null, body } as any], 10)
    expect(block).toContain('xxxxxxxxx')
    expect(/[\uD800-\uDFFF]/.test(block.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''))).toBe(false)
  })

  it('cleans every text field of a scraped post before it is saved', () => {
    const post = { platform: 'LINKEDIN', body: `Yoga ${halfEmoji}class`, title: null, author: `Ann${halfEmoji}`, platformScore: 3, postedAt: null }
    expect(cleanTextFields(post)).toEqual({ platform: 'LINKEDIN', body: 'Yoga class', title: null, author: 'Ann', platformScore: 3, postedAt: null })
  })
})
