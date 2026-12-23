import { expect, test } from 'claude-code/testing'

import { liveFileName } from '../hooks/parse'
import { itemsOf, liveName } from '../hooks/snaps'

test('names a project the way the MCP server does', () => {
  expect(liveName('C:\\Users\\Me\\My Shop')).toBe('c-users-me-my-shop')
  expect(liveFileName('/home/me/shop/')).toBe(`${liveName('/home/me/shop/')}.json`)
})

test('reads what waits, and nothing that is not a snap', () => {
  const item = { key: '20261223-1-ab12.snap.1', now: true, message: 'Line it up', beside: 'A snap' }
  expect(itemsOf(JSON.stringify({ items: [item, { key: '../x', message: 'no' }, { key: 'a' }, null] }))).toEqual([item])
  for (const bad of ['', '{', '[]', '{"items":3}', undefined]) expect(itemsOf(bad)).toEqual([])
})
