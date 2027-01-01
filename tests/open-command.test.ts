import { describe, expect, test, tier } from 'claude-code/testing'

import { openBytesArgv, openFileArgv } from '../hooks/open-command'

tier('user')

const HOSTILE = '/work/a "b"; $(touch pwned) ;.png'

describe('open-command', () => {
  test('the command and the path are arguments of sh, never part of its script', () => {
    const [shell, flag, script, name, ...args] = openFileArgv('my viewer; rm -rf x', HOSTILE)

    expect([shell, flag, name]).toEqual(['sh', '-c', 'sh'])
    expect(args).toEqual(['my viewer; rm -rf x', HOSTILE])
    expect(script).toBe(openFileArgv('', '/work/shot.png')[2])
  })

  test('written bytes pass the command and the file name the same way', () => {
    expect(openBytesArgv('imv-dir', 'gone_0.png').slice(-2)).toEqual(['imv-dir', 'gone_0.png'])
  })
})
