import { describe, expect, it } from 'vitest'
import { matchSources } from '../src/main/capture/sources'

const src = (display_id: string, empty = false) => ({ display_id, empty })

describe('matchSources', () => {
  it('pairs displays and sources by display id', () => {
    expect(matchSources(['10', '20'], [src('20'), src('10')])).toEqual({
      pairs: [
        ['10', 1],
        ['20', 0],
      ],
      empty: [],
      unmatched: [],
    })
  })

  it('pairs by order when ids are empty or unknown and the counts match', () => {
    expect(matchSources(['2528732444'], [src('')]).pairs).toEqual([['2528732444', 0]])
    expect(matchSources(['10', '20'], [src(''), src('x')]).pairs).toEqual([
      ['10', 0],
      ['20', 1],
    ])
    // Known ids keep their pairing; only the rest are paired by order.
    expect(matchSources(['10', '20', '30'], [src(''), src('20'), src('')]).pairs).toEqual([
      ['10', 0],
      ['20', 1],
      ['30', 2],
    ])
  })

  it('does not guess when the counts differ, and reports what it could not use', () => {
    expect(matchSources(['10', '20'], [src('')])).toEqual({ pairs: [], empty: [], unmatched: [0] })
    expect(matchSources(['10', '20'], [src('10'), src(''), src('')])).toEqual({
      pairs: [['10', 0]],
      empty: [],
      unmatched: [1, 2],
    })
  })

  it('flags empty thumbnails instead of pairing them', () => {
    expect(matchSources(['10', '20'], [src('10', true), src('20')])).toEqual({
      pairs: [['20', 1]],
      empty: ['10'],
      unmatched: [],
    })
    expect(matchSources(['10'], [src('', true)])).toEqual({ pairs: [], empty: ['10'], unmatched: [] })
  })
})
