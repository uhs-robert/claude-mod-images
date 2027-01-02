import { describe, expect, test, tier } from 'claude-code/testing'

import { webpFrameOf } from '../hooks/webp-frame'
import { WEBPS } from './fixtures'

tier('user')

const le = (value: number, length: number) => Array.from({ length }, (_, at) => (value >>> (8 * at)) & 0xff)

const ascii = (text: string) => [...text].map(char => char.charCodeAt(0))

const chunk = (type: string, data: number[]) => [
  ...ascii(type),
  ...le(data.length, 4),
  ...data,
  ...(data.length & 1 ? [0] : []),
]

const webp = (...chunks: number[][]) => {
  const body = [...ascii('WEBP'), ...chunks.flat()]

  return new Uint8Array([...ascii('RIFF'), ...le(body.length, 4), ...body])
}

// A VP8X header's data: flags, three unused bytes, each canvas side less one.
const vp8x = (width: number, height: number) => [0, 0, 0, 0, ...le(width - 1, 3), ...le(height - 1, 3)]

// The chunks of a file after its 12-byte RIFF header and any VP8X.
const chunksAfter = (base64: string, skipped: number) => [...Uint8Array.fromBase64(base64).subarray(12 + skipped)]

const VP8X_BYTES = 18

// An ANMF chunk holding `data`, its frame at `left`, `top`.
const anmf = (left: number, top: number, data: number[]) =>
  chunk('ANMF', [...le(left / 2, 3), ...le(top / 2, 3), ...Array<number>(10).fill(0), ...data])

describe('webp-frame', () => {
  test('a still WebP is itself on a canvas of its own size', () => {
    for (const [base64, size] of [
      [WEBPS.LOSSY, { width: 16, height: 12 }],
      [WEBPS.ALPHA, { width: 16, height: 12 }],
      [WEBPS.LOSSLESS, { width: 2, height: 2 }],
    ] as const) {
      const file = Uint8Array.fromBase64(base64)

      expect(webpFrameOf(file)).toEqual({ bytes: file, size, canvas: size, left: 0, top: 0 })
    }
  })

  test("an animation gives its first frame as a still file", () => {
    const { bytes, canvas } = webpFrameOf(Uint8Array.fromBase64(WEBPS.ANIMATED))

    expect(canvas).toEqual({ width: 2, height: 2 })
    expect(webpFrameOf(bytes).size).toEqual({ width: 2, height: 2 })
    expect(String.fromCharCode(...bytes)).not.toContain('ANMF')
  })

  test('a first frame keeps its place on the canvas and its alpha', () => {
    const frame = anmf(4, 2, chunksAfter(WEBPS.ALPHA, VP8X_BYTES))
    const { bytes, size, canvas, left, top } = webpFrameOf(webp(chunk('VP8X', vp8x(40, 20)), frame))

    expect({ size, canvas, left, top }).toEqual({
      size: { width: 16, height: 12 },
      canvas: { width: 40, height: 20 },
      left: 4,
      top: 2,
    })
    // The still file is the one the fixture is: VP8X, ALPH and VP8.
    expect([...bytes.subarray(30)]).toEqual(chunksAfter(WEBPS.ALPHA, VP8X_BYTES))
    expect(() => webpFrameOf(webp(chunk('VP8X', vp8x(18, 20)), frame))).toThrow('does not fit its canvas')
  })

  test('a file cut short anywhere is refused', () => {
    for (const base64 of Object.values(WEBPS)) {
      const file = Uint8Array.fromBase64(base64)

      for (let length = 0; length < file.length; length++) {
        expect(() => webpFrameOf(file.subarray(0, length))).toThrow()
      }
    }
  })

  test('a header asking for a huge picture is refused', () => {
    // 16383 a side in a lossy frame, 16384 in a lossless one, and a 2^24 canvas.
    const lossy = [0, 0, 0, 0x9d, 0x01, 0x2a, 0xff, 0x3f, 0xff, 0x3f]
    const lossless = [0x2f, 0xff, 0xff, 0xff, 0x0f]
    const frame = anmf(0, 0, chunk('VP8L', lossless))

    expect(() => webpFrameOf(webp(chunk('VP8 ', lossy)))).toThrow('16383×16383 is more than')
    expect(() => webpFrameOf(webp(chunk('VP8L', lossless)))).toThrow('16384×16384 is more than')
    expect(() => webpFrameOf(webp(chunk('VP8X', vp8x(1 << 24, 1 << 24)), frame))).toThrow('is more than')
    expect(() => webpFrameOf(webp(chunk('VP8X', vp8x(2, 2)), frame))).toThrow('is more than')
  })

  test('a malformed WebP is refused', () => {
    expect(() => webpFrameOf(new Uint8Array(40))).toThrow('not a WebP')
    expect(() => webpFrameOf(webp())).toThrow('holds no picture')
    expect(() => webpFrameOf(webp(chunk('VP8 ', Array<number>(10).fill(0))))).toThrow('no key frame')
    expect(() => webpFrameOf(webp(chunk('VP8L', [0, 0, 0, 0, 0])))).toThrow('no header')
    expect(() => webpFrameOf(webp(anmf(0, 0, [])))).toThrow('no canvas')
  })
})
