import type { ProcessRunInit, ProcessRunResult } from 'claude-code'
import { describe, expect, test, tier } from 'claude-code/testing'

import { MAX_WEBP_CONVERSIONS, WEBP_TIMEOUT_MS } from '../hooks/limits'
import { webpConverter } from '../hooks/webp-converter'
import { WEBPS } from './fixtures'

tier('user')

type Run = { argv: readonly string[]; init: ProcessRunInit; end: (result: ProcessRunResult | Error) => void }

// A converter whose commands wait for the test to end them.
const served = () => {
  const runs: Run[] = []
  const redraws = { count: 0 }
  const converter = webpConverter(20)
  const host = {
    run: (argv: readonly string[], init: ProcessRunInit) =>
      new Promise<ProcessRunResult>((resolve, reject) => {
        runs.push({ argv, init, end: result => (result instanceof Error ? reject(result) : resolve(result)) })
      }),
    log: () => {},
    redraw: () => void redraws.count++,
  }

  return { runs, redraws, converter, host }
}

const settle = async () => {
  for (let turn = 0; turn < 20; turn++) {
    await Promise.resolve()
  }
}

// Newer engines add fields to the result that the checked-in types lack.
const ran = (exitCode: number, stdout: string, stderr: string) => ({ exitCode, stdout, stderr }) as ProcessRunResult

const rgbaResult = (width: number, height: number) =>
  ran(0, `${new Uint8Array(width * height * 4).toBase64()}\n`, 'magick\n')

// `count` different WebPs: the lossy fixture with trailing bytes past the RIFF.
const different = (count: number) =>
  Array.from({ length: count }, (_, at) =>
    new Uint8Array([...Uint8Array.fromBase64(WEBPS.LOSSY), at]).toBase64(),
  )

// The converter's answer to one command that ends as `result`.
const answerTo = async (result: ProcessRunResult | Error) => {
  const { runs, converter, host } = served()

  converter.serve(host)
  converter.convert(WEBPS.LOSSY)
  await settle()
  runs[0]!.end(result)
  await settle()

  return converter.convert(WEBPS.LOSSY)
}

describe('webp-converter', () => {
  test('the command line holds numbers alone, and the picture goes in on stdin', async () => {
    const { runs, converter, host } = served()

    converter.serve(host)
    expect(converter.convert(WEBPS.LOSSY)).toBeUndefined()
    await settle()

    const [shell, flag, script, name, ...numbers] = runs[0]!.argv

    expect([shell, flag, name]).toEqual(['sh', '-c', 'sh'])
    expect(numbers).toEqual(['16', '12', '0', '0', '16', '12'])
    expect(script).toContain('webp:-')
    expect(script).toContain('-f webp_pipe -c:v webp')
    expect(runs[0]!.init).toEqual({ stdin: WEBPS.LOSSY, timeoutMs: WEBP_TIMEOUT_MS })

    runs[0]!.end(rgbaResult(16, 12))
    await settle()

    expect(converter.convert(WEBPS.LOSSY)).toMatchObject({ width: 16, height: 12 })
  })

  test('a picture converts once, however often and whenever it is asked for', async () => {
    const { runs, redraws, converter, host } = served()

    converter.serve(host)
    converter.convert(WEBPS.LOSSY)
    expect(converter.convert(WEBPS.LOSSY)).toBeUndefined()
    await settle()
    runs[0]!.end(new Error('still running after 5000ms'))
    await settle()

    const failed = converter.convert(WEBPS.LOSSY)

    expect(failed).toMatchObject({ reason: 'its conversion did not finish within 5 s' })
    expect(converter.convert(WEBPS.LOSSY)).toBe(failed)
    expect(runs).toHaveLength(1)
    expect(redraws.count).toBe(1)
  })

  test('nothing runs until it is served, then only so many at once', async () => {
    const { runs, redraws, converter, host } = served()
    const all = different(8)

    all.forEach(base64 => converter.convert(base64))
    await settle()
    expect(runs).toHaveLength(0)

    converter.serve(host)
    await settle()
    expect(runs).toHaveLength(MAX_WEBP_CONVERSIONS)

    for (let at = 0; at < 8; at++) {
      expect(redraws.count).toBe(0)
      runs[at]!.end(rgbaResult(16, 12))
      await settle()
    }

    expect(all.every(base64 => converter.convert(base64))).toBe(true)
    expect(runs).toHaveLength(8)
    // One for them all: each redraw draws every row holding a WebP again.
    expect(redraws.count).toBe(1)
  })

  test('each failure says what went wrong', async () => {
    const reasonOf = async (result: ProcessRunResult | Error) => ((await answerTo(result)) as { reason: string }).reason

    expect(await reasonOf(ran(127, '', ''))).toContain('neither is installed')
    expect(await reasonOf(ran(1, '', 'ffmpeg\nbad data'))).toBe('ffmpeg could not convert it')
    expect(await reasonOf(rgbaResult(2, 2))).toBe('magick could not convert it')
    expect(await reasonOf(new Error('aborted: still running after 5000ms'))).toBe(
      'its conversion did not finish within 5 s',
    )
    expect(await reasonOf(new Error('ENOENT: sh'))).toBe('its conversion did not run: ENOENT: sh')
  })

  test('a file refused from its header runs nothing', async () => {
    const { runs, converter, host } = served()

    converter.serve(host)

    converter.convert('AAAA')
    await settle()

    expect(converter.convert('AAAA')).toEqual({ reason: 'the file is not a WebP' })
    expect(runs).toHaveLength(0)
  })
})
