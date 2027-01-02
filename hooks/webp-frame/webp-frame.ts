import { MAX_WEBP_PIXELS } from '../limits'

// The converter gets one still frame whose sizes were read here: a header can
// ask for 16383 pixels a side, and ImageMagick decodes every frame of an
// animation before it hands out the first, over 1 GB for a few hundred small
// ones.

type Size = { width: number; height: number }

/**
 * A still WebP to convert, and where it sits on the canvas it is shown on.
 */
export type WebpFrame = {
  bytes: Uint8Array
  size: Size
  canvas: Size
  left: number
  top: number
}

type Chunk = { type: string; data: Uint8Array }

const u16 = (bytes: Uint8Array, at: number) => bytes[at]! | (bytes[at + 1]! << 8)

const u24 = (bytes: Uint8Array, at: number) => u16(bytes, at) | (bytes[at + 2]! << 16)

const u32 = (bytes: Uint8Array, at: number) => u16(bytes, at) + u16(bytes, at + 2) * 0x10000

const le = (value: number, length: number) => Array.from({ length }, (_, at) => (value >>> (8 * at)) & 0xff)

const ascii = (text: string) => [...text].map(char => char.charCodeAt(0))

const fourccAt = (bytes: Uint8Array, at: number) => String.fromCharCode(...bytes.subarray(at, at + 4))

// A RIFF chunk is a fourCC, a little-endian size and the data, padded to an
// even length.
const chunksOf = (bytes: Uint8Array): Chunk[] => {
  const chunks: Chunk[] = []

  for (let at = 0; at < bytes.length; ) {
    const size = at + 8 <= bytes.length ? u32(bytes, at + 4) : Infinity

    if (size > bytes.length - at - 8) {
      throw new Error('the WebP is truncated')
    }

    chunks.push({ type: fourccAt(bytes, at), data: bytes.subarray(at + 8, at + 8 + size) })
    at += 8 + size + (size & 1)
  }

  return chunks
}

const checked = ({ width, height }: Size): Size => {
  if (width < 1 || height < 1 || width * height > MAX_WEBP_PIXELS) {
    throw new Error(`${width}×${height} is more than a WebP is converted at`)
  }

  return { width, height }
}

// VP8L has a signature byte, then each side less one in 14 bits. VP8 has a
// key frame's 3-byte tag (bit 0 clear), a start code, then each side in 14.
const sizeOf = ({ type, data }: Chunk): Size => {
  if (type === 'VP8L') {
    if (data.length < 5 || data[0] !== 0x2f) {
      throw new Error('the lossless WebP has no header')
    }

    const bits = u32(data, 1)

    return checked({ width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 })
  }

  if (data.length < 10 || data[0]! & 1 || data[3] !== 0x9d || data[4] !== 0x01 || data[5] !== 0x2a) {
    throw new Error('the lossy WebP has no key frame')
  }

  return checked({ width: u16(data, 6) & 0x3fff, height: u16(data, 8) & 0x3fff })
}

const imageOf = (chunks: Chunk[]) => {
  const image = chunks.find(({ type }) => type === 'VP8 ' || type === 'VP8L')

  if (!image) {
    throw new Error('the WebP holds no picture')
  }

  return image
}

const chunkBytes = (type: string, data: ArrayLike<number>) => [
  ...ascii(type),
  ...le(data.length, 4),
  ...Array.from(data),
  ...(data.length & 1 ? [0] : []),
]

// An animation's frame as a file of its own. Alpha beside a lossy picture is
// only read under a VP8X header that announces it.
const stillOf = (chunks: Chunk[], { width, height }: Size) => {
  const alpha = chunks.find(({ type }) => type === 'ALPH')
  const image = imageOf(chunks)
  const header = alpha ? chunkBytes('VP8X', [0x10, 0, 0, 0, ...le(width - 1, 3), ...le(height - 1, 3)]) : []
  const body = [
    ...ascii('WEBP'),
    ...header,
    ...(alpha ? chunkBytes('ALPH', alpha.data) : []),
    ...chunkBytes(image.type, image.data),
  ]

  return new Uint8Array([...ascii('RIFF'), ...le(body.length, 4), ...body])
}

// An ANMF chunk opens with its place on the canvas, x and y halved, and 10
// bytes more of size, duration and flags.
const firstFrameOf = (anmf: Uint8Array, canvas: Size): WebpFrame => {
  if (anmf.length < 16) {
    throw new Error('the WebP is truncated')
  }

  const left = u24(anmf, 0) * 2
  const top = u24(anmf, 3) * 2
  const chunks = chunksOf(anmf.subarray(16))
  const size = sizeOf(imageOf(chunks))

  if (left + size.width > canvas.width || top + size.height > canvas.height) {
    throw new Error('the WebP frame does not fit its canvas')
  }

  return { bytes: stillOf(chunks, size), size, canvas, left, top }
}

/**
 * The still picture a WebP shows: itself, or an animation's first frame.
 *
 * @param bytes the whole file
 * @returns the frame and its canvas
 * @throws on a file that is not a WebP, is truncated or malformed, or is over
 *   `MAX_WEBP_PIXELS`
 */
export const webpFrameOf = (bytes: Uint8Array): WebpFrame => {
  if (bytes.length < 12 || fourccAt(bytes, 0) !== 'RIFF' || fourccAt(bytes, 8) !== 'WEBP') {
    throw new Error('the file is not a WebP')
  }

  const end = 8 + u32(bytes, 4)

  if (end > bytes.length) {
    throw new Error('the WebP is truncated')
  }

  const chunks = chunksOf(bytes.subarray(12, end))
  const header = chunks.find(({ type }) => type === 'VP8X')?.data
  const canvas =
    header && header.length >= 10 ? checked({ width: u24(header, 4) + 1, height: u24(header, 7) + 1 }) : undefined
  const animation = chunks.find(({ type }) => type === 'ANMF')

  if (animation) {
    if (!canvas) {
      throw new Error('the animated WebP has no canvas')
    }

    return firstFrameOf(animation.data, canvas)
  }

  const size = sizeOf(imageOf(chunks))

  return { bytes: bytes.subarray(0, end), size, canvas: size, left: 0, top: 0 }
}
