import type { ProcessRunInit, ProcessRunResult } from 'claude-code'

import type { Rgba } from '../fit-rgba'
import {
  MAX_PIXELS_PER_ROW,
  MAX_RGBA_SIDE,
  MAX_SOURCE_BYTES,
  MAX_WEBP_CONVERSIONS,
  WEBP_TIMEOUT_MS,
} from '../limits'
import { type WebpFrame, webpFrameOf } from '../webp-frame'

/**
 * What a conversion needs of the engine. A hooks module spells `$.process.run`
 * where it calls it, so `$` itself is not passed here.
 */
export type Host = {
  run: (argv: readonly string[], init: ProcessRunInit) => Promise<ProcessRunResult>
  log: (text: string) => void
  /** Draws again the rows waiting on conversions. */
  redraw: () => void
}

/**
 * A WebP's pixels, or why it has none.
 */
export type Converted = Rgba | { reason: string }

// The memory limits are what ImageMagick needs for MAX_WEBP_PIXELS, at 16
// bytes a pixel and three copies.
//
// $1 and $2 are the canvas, $3 and $4 the frame's place on it, $5 and $6 the
// size to shrink to, all numbers. The WebP goes in on stdin and RGBA comes out
// on stdout, both base64 since run carries only text. The input format is named,
// so neither tool picks a decoder from the bytes. The first line of stderr names
// the tool, and the exit status is the tool's, not that of the base64 after it.
const CONVERT = `
if command -v magick >/dev/null 2>&1; then
  set -- magick -limit thread 1 -limit memory 1GiB -limit map 2GiB -limit disk 0 -limit time ${WEBP_TIMEOUT_MS / 1000} \\
    webp:- -background none -extent "$1x$2-$3-$4" -resize "$5x$6!" -depth 8 rgba:-
elif command -v ffmpeg >/dev/null 2>&1; then
  set -- ffmpeg -nostdin -v error -max_alloc 268435456 -timelimit ${WEBP_TIMEOUT_MS / 1000} \\
    -protocol_whitelist pipe -threads 1 -f webp_pipe -c:v webp -i pipe:0 -frames:v 1 \\
    -vf "format=rgba,pad=$1:$2:$3:$4:color=black@0,scale=$5:$6" -f rawvideo -pix_fmt rgba pipe:1
else
  exit 127
fi
echo "$1" >&2
exec 4>&1
status=$({ { base64 -d | "$@" 3>&- 4>&-; echo $? >&3; } | base64 >&4; } 3>&1)
exit "$status"
`

// The size a WebP is converted to: what a row of maxRows can show, and never
// more than one drawing's source bytes or an RGBA source's side.
const targetOf = ({ width, height }: WebpFrame['canvas'], max_rows: number) => {
  const scale = Math.min(
    1,
    Math.sqrt(MAX_SOURCE_BYTES / 4 / (width * height)),
    MAX_RGBA_SIDE / width,
    ((max_rows - 1) * MAX_PIXELS_PER_ROW) / height,
    MAX_RGBA_SIDE / height,
  )

  return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) }
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

const convertWith = async (host: Host, base64: string, max_rows: number): Promise<Converted> => {
  let frame: WebpFrame

  try {
    frame = webpFrameOf(Uint8Array.fromBase64(base64))
  } catch (error) {
    return { reason: messageOf(error) }
  }

  const { bytes, canvas, left, top } = frame
  const { width, height } = targetOf(canvas, max_rows)
  const numbers = [canvas.width, canvas.height, left, top, width, height].map(String)

  try {
    const { exitCode, stdout, stderr } = await host.run(['sh', '-c', CONVERT, 'sh', ...numbers], {
      stdin: bytes.toBase64(),
      timeoutMs: WEBP_TIMEOUT_MS,
    })
    const tool = stderr.split('\n')[0]

    if (exitCode === 127 && !tool) {
      return { reason: 'WebP needs ImageMagick (magick) or ffmpeg, and neither is installed' }
    }

    const data = exitCode === 0 ? Uint8Array.fromBase64(stdout) : undefined

    if (data?.length !== width * height * 4) {
      host.log(`inline-images: a WebP conversion exited with status ${exitCode}: ${stderr.trim()}`)

      return { reason: `${tool || 'the converter'} could not convert it` }
    }

    return { data, width, height }
  } catch (error) {
    const message = messageOf(error)

    return {
      reason: message.includes('still running')
        ? `its conversion did not finish within ${WEBP_TIMEOUT_MS / 1000} s`
        : `its conversion did not run: ${message}`,
    }
  }
}

/**
 * Converts WebP pictures with ImageMagick or ffmpeg, each once: a picture asked
 * for again, while it converts or after, is not converted again, whether it
 * converted or failed. Nothing converts until `serve` is called.
 *
 * @param max_rows the `maxRows` option, which bounds the size converted to
 * @returns `serve`, which takes the session's start's way to run a command and
 *   draw again, and `convert`, which gives what a WebP's base64 converted to,
 *   or undefined while it has yet to; `redraw` follows once none is pending
 */
export const webpConverter = (max_rows: number) => {
  // Never evicted, so up to 2 MiB a picture for the session: every row holding
  // a WebP draws again once, when the last pending conversion ends, and past a
  // bound they would evict each other's and convert again without end.
  const held = new Map<string, { converted?: Converted }>()
  const jobs: Array<(host: Host) => Promise<void>> = []
  const idle: Array<() => void> = []
  let pending = 0

  const work = async (host: Host) => {
    for (;;) {
      const job = jobs.shift()

      if (job) {
        await job(host)
      } else {
        await new Promise<void>(resolve => idle.push(resolve))
      }
    }
  }

  // The engine aborts a run with the dispatch whose async chain made it, and a
  // drawing's is over long before a conversion may be. So the runs are made by
  // loops begun at the session's start, not by the drawing that asks.
  const serve = (host: Host) => {
    for (let worker = 0; worker < MAX_WEBP_CONVERSIONS; worker++) {
      void work(host)
    }
  }

  const convert = (base64: string): Converted | undefined => {
    const known = held.get(base64)

    if (known) {
      return known.converted
    }

    const entry: { converted?: Converted } = {}

    held.set(base64, entry)
    pending++
    jobs.push(async host => {
      entry.converted = await convertWith(host, base64, max_rows)

      // Not after each: a redraw draws every row holding a WebP, shrinking its
      // pictures again, and a resumed session's redraws then overtake each
      // other until the engine skips them and the rows stay blank.
      if (--pending === 0) {
        host.redraw()
      }
    })
    idle.shift()?.()

    return undefined
  }

  return { serve, convert }
}
