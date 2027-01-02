import {
  type EngineInterface,
  type On,
  type PluginOptions,
  read,
  type RenderElement,
  type RenderInput,
  update,
} from 'claude-code'

import { drawableOf, drawableOfRgba, type Drawable } from './drawable-of'
import { IMAGES_COMMAND, isOffAfter } from './images-command'
import { MAX_HELD_PICTURES, MAX_SOURCE_BYTES } from './limits'
import { maxRowsOf } from './max-rows-of'
import { openBytesArgv, openFileArgv } from './open-command'
import { PASTED_IMAGE_MARKER, pastedPicturesOf } from './pasted-pictures-of'
import { type Picture, picturesOf } from './pictures-of'
import { picturesView, type Shown } from './pictures-view'
import { roomOf } from './room-of'
import { type SentFile, sentFilesOf } from './sent-files-of'
import { webpConverter } from './webp-converter'

const IS_HIDDEN = { plugin: 'inline-images', key: 'isHidden' } as const
const IS_OFF = { plugin: 'inline-images', key: 'isOff' } as const
const CONVERTED = { plugin: 'inline-images', key: 'converted' } as const

/**
 * What every drawing of pictures shares for the module's life: the decoded
 * pictures, each prompt's pasted ones, the WebP converter, and the `maxRows`
 * and `open_command` options.
 */
type Held = {
  drawables: Map<string, Drawable>
  pasted: Map<string, Picture[]>
  openable: Map<string, Picture>
  sent: Map<string, Promise<Picture[]>>
  webp: ReturnType<typeof webpConverter>
  maxRows: number
  openCommand: string
}

type Call = { tool_use_id?: string; tool: string; input: unknown; output?: unknown }

const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
}

// The file a Read or send named, at full size and as it is now, while it is
// still there; otherwise the bytes that were drawn (a paste or MCP image has
// no file) under a name made from the picture's id.
async function openPicture($: EngineInterface, openCommand: string, picture: Picture) {
  const hasFile = picture.path !== undefined && (await $.fs.exists(picture.path).catch(() => false))
  const extension = EXTENSIONS[picture.mediaType] ?? 'img'
  const fileName = `${picture.id.replace(/[^A-Za-z0-9_-]/g, '_')}.${extension}`

  const { exitCode, stderr } = hasFile
    ? await $.process.run(openFileArgv(openCommand, picture.path!))
    : await $.process.run(openBytesArgv(openCommand, fileName), { stdin: picture.base64 })

  if (exitCode !== 0) {
    $.ui.log(`inline-images: could not open ${picture.name}: ${stderr.trim() || `exit ${exitCode}`}`)
  }
}

// A WebP is converted by another program, which the row does not wait for:
// undefined until it ends, and the row draws again once no conversion is
// pending.
const webpDrawableOf = (held: Held, base64: string, maxBytes: number): Drawable | undefined => {
  const converted = held.webp.convert(base64)

  if (!converted) {
    return undefined
  }

  return 'reason' in converted ? converted : drawableOfRgba(converted, maxBytes)
}

const drawableFor = (held: Held, picture: Picture, maxBytes: number) => {
  const { drawables } = held
  const key = `${maxBytes}:${picture.base64}`
  const drawable =
    drawables.get(key) ??
    (picture.mediaType === 'image/webp'
      ? webpDrawableOf(held, picture.base64, maxBytes)
      : drawableOf(picture, maxBytes))

  if (!drawable) {
    return undefined
  }

  drawables.delete(key)
  drawables.set(key, drawable)

  if (drawables.size > MAX_HELD_PICTURES) {
    drawables.delete(drawables.keys().next().value!)
  }

  return drawable
}

// A sent file is read once per call and never evicted: the path may be written
// over by a later send, and the row should keep showing what was sent then. A
// file gone or over fs.read's 4 MiB draws nothing.
async function sentPicturesOf($: EngineInterface, held: Held, call: Parameters<typeof sentFilesOf>[0]): Promise<Picture[]> {
  const files = sentFilesOf(call)

  if (files.length === 0) {
    return []
  }

  const id = call.tool_use_id!
  const known = held.sent.get(id)

  if (known) {
    return known
  }

  const reading = Promise.all(
    files.map(async (file: SentFile): Promise<Picture | null> => {
      try {
        const { base64 } = await $.fs.read(file.path, { as: 'bytes' })

        return { ...file, base64 }
      } catch {
        return null
      }
    }),
  ).then(pictures => pictures.filter(picture => picture !== null))

  held.sent.set(id, reading)

  return reading
}

async function callPicturesOf($: EngineInterface, held: Held, call: Call): Promise<Picture[]> {
  return call.tool === 'SendUserFile' ? sentPicturesOf($, held, call) : picturesOf(call)
}

// Reading `isHidden` while drawing subscribes the row, so a toggle redraws it.
async function shownOf($: EngineInterface, held: Held, pictures: ReadonlyArray<Picture>): Promise<Shown[]> {
  const maxBytes = Math.floor(MAX_SOURCE_BYTES / pictures.length)

  // Never evicted: a row still on screen may not draw again, and its click has
  // to find the picture.
  pictures.forEach(picture => held.openable.set(picture.id, picture))

  // Subscribes the row to the end of the pending conversions; read before any
  // is asked for, so none ends unseen.
  if (pictures.some(picture => picture.mediaType === 'image/webp')) {
    await read($, CONVERTED)
  }

  const shown = await Promise.all(
    pictures.map(async (picture): Promise<Shown | null> => {
      const drawable = drawableFor(held, picture, maxBytes)
      const isHidden = (await read($, { ...IS_HIDDEN, id: picture.id })) ?? false

      return drawable
        ? { id: picture.id, drawable, name: picture.name, isHidden, onToggle: () => void toggle($, picture.id) }
        : null
    }),
  )

  return shown.filter(picture => picture !== null)
}

async function toggle($: EngineInterface, id: string) {
  await update($, { ...IS_HIDDEN, id }, isHidden => !isHidden)
}

// A prompt row's pictures, found once per row: the conversation is read
// again only while no message holds the row's text yet.
async function pastedOf(
  $: EngineInterface,
  pasted: Map<string, Picture[]>,
  requestId: string,
  text: string,
): Promise<Picture[]> {
  const known = pasted.get(requestId)

  if (known) {
    return known
  }

  const found = pastedPicturesOf(await $.session.messages({ as: 'api' }), text, requestId)

  if (found) {
    pasted.set(requestId, found)
  }

  return found ?? []
}

// The row as the engine drew it, with its pictures under it; the row alone
// while there are none or `/images off` holds (read here, so it redraws).
async function withPictures(
  $: EngineInterface,
  e: RenderInput<'ToolUse' | 'ToolResult' | 'ToolGroup' | 'UserMessage', 'terminal'>,
  drawn: RenderElement,
  pictures: ReadonlyArray<Picture>,
  held: Held,
): Promise<RenderElement> {
  if (pictures.length === 0 || (await read($, IS_OFF))) {
    return drawn
  }

  const { Box, Button, Client, Text, Image } = $.ui.resolve(e)
  const shown = await shownOf($, held, pictures)

  if (shown.length === 0) {
    return drawn
  }

  return (
    <Box flexDirection="column">
      {drawn}
      {picturesView({ Box, Button, Client, Text, Image }, shown, roomOf(e.viewport, held.maxRows))}
    </Box>
  )
}

/**
 * Registers the pictures on the terminal: under a Read or MCP row that
 * returned images or a SendUserFile row that sent them, under a collapsed group's line for each such call, and
 * under a prompt for each image pasted into it; a click on one opens it in
 * the image viewer, and a click on its caption hides or shows it. `/images`
 * stops and starts them all for the session.
 *
 * An expanded group draws its calls as `ToolUse` rows, so each picture draws
 * once whichever way its call is shown, hidden or not in both.
 *
 * @param on the engine's registrar
 * @param options `maxRows`, the tallest a picture draws, caption included, and
 *   `open_command`, the program a click runs
 */
export function register(on: On, options: PluginOptions) {
  // A row draws many times (running, done, each scroll); decode it once per
  // share, the tree's source bytes split evenly across its pictures.
  const max_rows = maxRowsOf(options.maxRows)
  const held: Held = {
    drawables: new Map(),
    pasted: new Map(),
    openable: new Map(),
    sent: new Map(),
    webp: webpConverter(max_rows),
    maxRows: max_rows,
    openCommand: String(options.open_command ?? ''),
  }

  on('session.start', async ($, e, next) => {
    held.webp.serve({
      run: (argv, init) => $.process.run(argv, init),
      log: text => $.ui.log(text, { to: 'debug' }),
      // A run cut off by the plugin unloading ends here too, with no state left
      // to write.
      redraw: () => void update($, CONVERTED, count => (count ?? 0) + 1).catch(() => {}),
    })
    await $.command.register(IMAGES_COMMAND)

    return next(e)
  })

  on('command.run', { command: 'images' }, async ($, e) => {
    const isOff = isOffAfter(e.args, (await read($, IS_OFF)) ?? false)

    if (isOff === null) {
      return { text: `Usage: /images [on|off]. "${e.args.trim()}" is neither.` }
    }

    await update($, IS_OFF, () => isOff)

    return { text: isOff ? 'Pictures are off for this session.' : 'Pictures are on.' }
  })

  // A SendUserFile row's header is empty and its result line names the file,
  // so its pictures go under the result rather than under the row.
  on('ui.render', { component: 'ToolUse', surface: 'terminal' }, async ($, e, next) =>
    e.props.tool === 'SendUserFile' ? next(e) : withPictures($, e, await next(e), picturesOf(e.props), held),
  )

  on('ui.render', { component: 'ToolResult', surface: 'terminal', props: { tool: 'SendUserFile' } }, async ($, e, next) =>
    withPictures($, e, await next(e), await sentPicturesOf($, held, e.props), held),
  )

  on(
    'ui.render',
    { component: 'ToolGroup', surface: 'terminal', props: { isExpanded: false } },
    async ($, e, next) => {
      const pictures = await Promise.all(e.props.calls.map(call => callPicturesOf($, held, call)))

      return withPictures($, e, await next(e), pictures.flat(), held)
    },
  )

  on(
    'ui.render',
    { component: 'UserMessage', surface: 'terminal', props: { origin: { kind: 'composer' } } },
    async ($, e, next) => {
      const drawn = await next(e)

      if (!e.props.text.includes(PASTED_IMAGE_MARKER)) {
        return drawn
      }

      return withPictures($, e, drawn, await pastedOf($, held.pasted, e.requestId, e.props.text), held)
    },
  )

  on('ui.message', { surface: 'terminal', module: 'hooks/click-to-open.tsx' }, async ($, e, next) => {
    const picture = typeof e.data === 'string' ? held.openable.get(e.data) : undefined

    if (picture) {
      await openPicture($, held.openCommand, picture)
    }

    return next(e)
  })
}
