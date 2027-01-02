import type { On, ProcessRunResult } from 'claude-code'
import { describe, type Engine, expect, test, tier } from 'claude-code/testing'

import { MAX_SOURCE_BYTES } from '../hooks/limits'
import { register } from '../hooks/register'
import { engineRow, MEDIUM_JPEG, readRow, TINY_GIF, TINY_JPEG, TINY_PNG, VIEWPORT, WEBPS } from './fixtures'

tier('user')

const PRESENTATION = { isFullscreen: true, columns: 100 }

// 16 by 12 RGBA pixels, base64, as the converter writes them.
const PIXELS = new Uint8Array(16 * 12 * 4).toBase64()

// Starts the session, which is when the plugin starts converting, over a
// converter that ends as `result`.
const converterAnswers = async ($: Engine, on: On, result: { exitCode: number; stdout: string; stderr: string }) => {
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  // Newer engines add fields to the result that the checked-in types lack.
  on('process.run', () => ({ value: result as ProcessRunResult }))
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
}

const mountRow = (
  $: Engine,
  props: ReturnType<typeof readRow>,
  surface: 'terminal' | 'desktop' = 'terminal',
) =>
  $.ui.mount({
    plugin: 'inline-images',
    surface,
    component: 'ToolUse',
    requestId: props.tool_use_id,
    props,
    viewport: VIEWPORT,
  })

describe('register', () => {
  test('a Read of a PNG draws it under the row as the PNG it is', async ($, on) => {
    engineRow(on)
    const ui = await mountRow($, readRow('png', 'image/png', TINY_PNG, '/work/shot.png'))
    const image = await ui.find({ type: 'Image' })

    expect(await ui.find({ type: 'Text', text: 'engine ToolUse' })).toBeDefined()
    expect(image?.props).toEqual({
      source: { png: TINY_PNG },
      columns: 2,
      rows: 1,
      alt: 'shot.png · 16×12',
    })
  })

  test('a Read of a JPEG draws its decoded pixels', async ($, on) => {
    engineRow(on)
    const ui = await mountRow($, readRow('jpeg', 'image/jpeg', TINY_JPEG))
    const source = (await ui.find({ type: 'Image' }))?.props.source as {
      rgba: string
      width: number
      height: number
    }

    expect(source.width).toBe(16)
    expect(source.height).toBe(12)
    expect(Uint8Array.fromBase64(source.rgba).length).toBe(16 * 12 * 4)
  })

  test("a Read of a GIF draws its first frame's pixels", async ($, on) => {
    engineRow(on)
    const ui = await mountRow($, readRow('gif', 'image/gif', TINY_GIF))
    const source = (await ui.find({ type: 'Image' }))?.props.source as {
      rgba: string
    }

    expect(Uint8Array.fromBase64(source.rgba).length).toBe(16 * 12 * 4)
  })

  test('a Read of a WebP draws the pixels the converter gave', async ($, on) => {
    engineRow(on)
    await converterAnswers($, on, { exitCode: 0, stdout: PIXELS, stderr: 'magick\n' })
    const ui = await mountRow($, readRow('webp', 'image/webp', WEBPS.LOSSY, '/work/a.webp'))

    expect((await ui.find({ type: 'Image' }))?.props).toMatchObject({
      source: { rgba: PIXELS, width: 16, height: 12 },
      alt: 'a.webp · 16×12',
    })
  })

  test('a WebP with no converter installed says so under the row', async ($, on) => {
    engineRow(on)
    await converterAnswers($, on, { exitCode: 127, stdout: '', stderr: '' })
    const ui = await mountRow($, readRow('webp', 'image/webp', WEBPS.LOSSY, '/work/a.webp'))

    expect(await ui.find({ type: 'Text', text: 'engine ToolUse' })).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /not drawn/ }))?.text).toBe(
      'a.webp not drawn: WebP needs ImageMagick (magick) or ffmpeg, and neither is installed',
    )
  })

  test('a row draws at once and does not wait for its WebP', async ($, on) => {
    engineRow(on)
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    on('command.register', ($, e) => ({ value: { command: e.name } }))
    on('process.run', () => new Promise<never>(() => {}))
    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })

    const ui = await mountRow($, readRow('slow', 'image/webp', WEBPS.LOSSY, '/work/a.webp'))

    expect(await ui.drawn()).toMatchObject({ type: 'Text', children: ['engine ToolUse'] })
  })

  test('a WebP draws from an MCP result, a paste and a sent file alike', async ($, on) => {
    engineRow(on)
    const block = { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: WEBPS.LOSSY } }
    on('fs.read', () => ({ value: { base64: WEBPS.LOSSY } }) as never)
    on('session.messages', () => ({
      value: [{ role: 'user' as const, content: [{ type: 'text', text: '[Image #1]' }, block] }],
    }))

    await converterAnswers($, on, { exitCode: 0, stdout: PIXELS, stderr: 'magick\n' })

    const mcp = await mountRow($, { ...readRow('mcpw', 'image/webp', ''), tool: 'mcp__shots__take', output: [block] })
    const pasted = await $.ui.mount({
      plugin: 'inline-images',
      surface: 'terminal',
      component: 'UserMessage',
      requestId: 'message-w',
      props: { text: '[Image #1]', origin: { kind: 'composer' }, isExpanded: false },
      viewport: VIEWPORT,
    })
    const sent = await $.ui.mount({
      plugin: 'inline-images',
      surface: 'terminal',
      component: 'ToolResult',
      requestId: 'sentw',
      props: {
        tool_use_id: 'sentw',
        tool: 'SendUserFile',
        output: { attachments: [{ path: '/tmp/a.webp', isImage: true, media_type: 'image/webp' }] },
        isErrored: false,
      },
      viewport: VIEWPORT,
    })

    for (const ui of [mcp, pasted, sent]) {
      expect((await ui.find({ type: 'Image' }))?.props.source).toEqual({ rgba: PIXELS, width: 16, height: 12 })
    }
  })

  test('a JPEG that does not decode says so', async ($, on) => {
    engineRow(on)
    const ui = await mountRow($, readRow('bad', 'image/jpeg', 'AAAA', '/work/bad.jpg'))

    expect(await ui.find({ type: 'Text', text: /^bad\.jpg not drawn: it did not decode/ })).toBeDefined()
  })

  test('a Read of text draws the row alone', async ($, on) => {
    engineRow(on)
    const ui = await mountRow($, { ...readRow('text', 'image/png', TINY_PNG), output: { type: 'text', file: { content: 'hi' } } })

    expect(await ui.drawn()).toMatchObject({ type: 'Text', children: ['engine ToolUse'] })
  })

  test('the desktop draws its own row, untouched', async ($, on) => {
    engineRow(on)
    const ui = await mountRow($, readRow('desk', 'image/png', TINY_PNG), 'desktop')

    expect(await ui.drawn()).toMatchObject({ type: 'Text', children: ['engine ToolUse'] })
  })

  test("a collapsed group draws each Read's picture under its line", async ($, on) => {
    engineRow(on)
    const calls = [
      readRow('one', 'image/png', TINY_PNG),
      { ...readRow('two', 'image/png', TINY_PNG), tool: 'Grep', output: { numFiles: 0 } },
      readRow('three', 'image/gif', TINY_GIF),
    ]

    const ui = await $.ui.mount({
      plugin: 'inline-images',
      surface: 'terminal',
      component: 'ToolGroup',
      props: { calls, isActive: false, isExpanded: false },
      viewport: VIEWPORT,
    })

    expect((await ui.findAll({ type: 'Image' })).map(image => image.props.alt)).toEqual([
      'one.img · 16×12',
      'three.img · 16×12',
    ])
  })

  test("a group's pictures share one drawing's 2 MiB of source", async ($, on) => {
    engineRow(on)
    const calls = ['one', 'two', 'three'].map(id => readRow(id, 'image/jpeg', MEDIUM_JPEG))

    const ui = await $.ui.mount({
      plugin: 'inline-images',
      surface: 'terminal',
      component: 'ToolGroup',
      props: { calls, isActive: false, isExpanded: false },
      viewport: VIEWPORT,
    })

    const bytes = (await ui.findAll({ type: 'Image' })).map(
      image => Uint8Array.fromBase64((image.props.source as { rgba: string }).rgba).length,
    )

    expect(bytes).toHaveLength(3)
    expect(bytes.reduce((sum, each) => sum + each, 0)).toBeLessThanOrEqual(MAX_SOURCE_BYTES)
  })

  test('pressing the caption hides the picture, and again shows it', async ($, on) => {
    engineRow(on)
    const ui = await mountRow($, readRow('shot', 'image/png', TINY_PNG, '/work/shot.png'))

    await ui.press({ key: 'shot#0' })

    expect(await ui.find({ type: 'Image' })).toBeUndefined()
    expect((await ui.find({ type: 'Button' }))?.text).toBe('▸ shot.png · 16×12')

    await ui.press({ key: 'shot#0' })

    expect(await ui.find({ type: 'Image' })).toBeDefined()
    expect((await ui.find({ type: 'Button' }))?.text).toBe('▾ shot.png · 16×12')
  })

  test("a picture hidden under a group's line stays hidden on its call's row", async ($, on) => {
    engineRow(on)
    const row = readRow('both', 'image/png', TINY_PNG)

    const group = await $.ui.mount({
      plugin: 'inline-images',
      surface: 'terminal',
      component: 'ToolGroup',
      props: { calls: [row], isActive: false, isExpanded: false },
      viewport: VIEWPORT,
    })

    await group.press({ key: 'both#0' })

    expect(await (await mountRow($, row)).find({ type: 'Image' })).toBeUndefined()
  })

  test('a click on a read picture opens its file in the image viewer', async ($, on) => {
    engineRow(on)
    const runs: { argv: readonly string[]; init?: { stdin?: string } }[] = []
    on('fs.exists', () => ({ value: true }))
    on('process.run', ($, e) => {
      runs.push(e)
      return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
    })
    const ui = await mountRow($, readRow('click', 'image/png', TINY_PNG, '/work/shot.png'))
    const target = { in: 'click click#0' }

    await ui.resize({ columns: 2, rows: 1, ...target })
    await ui.pointer({ type: 'down', x: 1, y: 0, button: 'left', ...target })
    await ui.pointer({ type: 'up', x: 1, y: 0, button: 'left', ...target })

    expect(runs.map(run => run.argv.slice(-2))).toEqual([['', '/work/shot.png']])
    expect(await ui.find({ type: 'Image' })).toBeDefined()
  })

  // The test engine loads the plugin with its default options and takes no
  // others, so this one registers the hooks itself and calls them.
  test('a click runs the program `open_command` names', async () => {
    const hooks = new Map<string, Function>()
    const on = (event: string, ...rest: unknown[]) => {
      const filter = rest.length > 1 ? (rest[0] as { component?: string }) : undefined

      hooks.set(filter?.component ?? event, rest.at(-1) as Function)
    }
    const runs: (readonly string[])[] = []
    const $ = {
      fs: { exists: async () => true },
      process: {
        run: async (argv: readonly string[]) => {
          runs.push(argv)

          return { exitCode: 0, stdout: '', stderr: '' }
        },
      },
      state: { get: async () => ({}) },
      ui: { resolve: () => ({ Box: 'Box', Button: 'Button', Client: 'Client', Text: 'Text', Image: 'Image' }) },
    }
    const next = async () => null

    register(on as never, { maxRows: 20, open_command: 'imv-dir' })
    await hooks.get('ToolUse')!($, { props: readRow('set', 'image/png', TINY_PNG, '/work/shot.png'), viewport: VIEWPORT }, next)
    await hooks.get('ui.message')!($, { data: 'set#0' }, next)

    expect(runs.map(argv => argv.slice(-2))).toEqual([['imv-dir', '/work/shot.png']])
  })

  test('a click on a picture with no file writes its bytes out and opens those', async ($, on) => {
    engineRow(on)
    const runs: { argv: readonly string[]; init?: { stdin?: string } }[] = []
    on('fs.exists', () => ({ value: false }))
    on('process.run', ($, e) => {
      runs.push(e)
      return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
    })
    const ui = await mountRow($, readRow('gone', 'image/png', TINY_PNG, '/work/gone.png'))
    const target = { in: 'click gone#0' }

    await ui.resize({ columns: 2, rows: 1, ...target })
    await ui.pointer({ type: 'down', x: 1, y: 0, button: 'left', ...target })
    await ui.pointer({ type: 'up', x: 1, y: 0, button: 'left', ...target })

    expect(runs.map(run => [run.argv.at(-1), run.init?.stdin])).toEqual([['gone_0.png', TINY_PNG]])
  })

  test('a click whose program fails says so in the transcript', async ($, on) => {
    engineRow(on)
    const logs: string[] = []
    on('fs.exists', () => ({ value: true }))
    on('process.run', () => ({ value: { exitCode: 127, stdout: '', stderr: 'nope: command not found\n' } }) as never)
    on('ui.log', ($, e) => {
      logs.push(e.text)

      return { value: undefined } as never
    })
    const ui = await mountRow($, readRow('fail', 'image/png', TINY_PNG, '/work/shot.png'))
    const target = { in: 'click fail#0' }

    await ui.resize({ columns: 2, rows: 1, ...target })
    await ui.pointer({ type: 'down', x: 1, y: 0, button: 'left', ...target })
    await ui.pointer({ type: 'up', x: 1, y: 0, button: 'left', ...target })

    expect(logs).toEqual(['inline-images: could not open shot.png: nope: command not found'])
  })

  test('a press dragged off the picture, or a right click, leaves it shown', async ($, on) => {
    engineRow(on)
    const ui = await mountRow($, readRow('drag', 'image/png', TINY_PNG))
    const target = { in: 'click drag#0' }

    await ui.resize({ columns: 2, rows: 1, ...target })
    await ui.pointer({ type: 'down', x: 0, y: 0, button: 'left', ...target })
    await ui.pointer({ type: 'up', x: 9, y: 3, button: 'left', ...target })
    await ui.pointer({ type: 'down', x: 0, y: 0, button: 'right', ...target })
    await ui.pointer({ type: 'up', x: 0, y: 0, button: 'right', ...target })

    expect(await ui.find({ type: 'Image' })).toBeDefined()
  })

  test('a sent image draws under its result line, not its row, and in its group, read once', async ($, on) => {
    engineRow(on)
    const reads: string[] = []
    on('fs.read', ($, e, next) => {
      reads.push(e.path)
      return e.path === '/tmp/shot.png' ? ({ value: { base64: TINY_PNG } } as never) : next(e)
    })
    const row = {
      ...readRow('send', 'image/png', TINY_PNG),
      tool: 'SendUserFile',
      input: { files: ['/tmp/shot.png', '/nonexistent-claude-images/gone.png'] },
      output: {
        attachments: [
          { path: '/tmp/shot.png', isImage: true, media_type: 'image/png' },
          { path: '/nonexistent-claude-images/gone.png', isImage: true, media_type: 'image/png' },
        ],
      },
    }

    const result = await $.ui.mount({
      plugin: 'inline-images',
      surface: 'terminal',
      component: 'ToolResult',
      requestId: 'send',
      props: { tool_use_id: 'send', tool: 'SendUserFile', output: row.output, isErrored: false },
      viewport: VIEWPORT,
    })

    expect(await (await mountRow($, row)).find({ type: 'Image' })).toBeUndefined()
    expect((await result.findAll({ type: 'Image' })).map(found => found.props.alt)).toEqual(['shot.png · 16×12'])
    const group = await $.ui.mount({
      plugin: 'inline-images',
      surface: 'terminal',
      component: 'ToolGroup',
      props: { calls: [row], isActive: false, isExpanded: false },
      viewport: VIEWPORT,
    })

    expect(await group.find({ type: 'Image' })).toBeDefined()
    expect(reads).toEqual(['/tmp/shot.png', '/nonexistent-claude-images/gone.png'])
  })

  test('a click still opens the first of more than 64 pictures', async ($, on) => {
    engineRow(on)
    const opened: string[] = []
    on('fs.exists', () => ({ value: true }))
    on('process.run', ($, e) => {
      opened.push(e.argv.at(-1)!)

      return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
    })
    const calls = Array.from({ length: 65 }, (_, at) => readRow(`many${at}`, 'image/png', TINY_PNG))
    const ui = await $.ui.mount({
      plugin: 'inline-images',
      surface: 'terminal',
      component: 'ToolGroup',
      props: { calls, isActive: false, isExpanded: false },
      viewport: VIEWPORT,
    })
    const target = { in: 'click many0#0' }

    await ui.resize({ columns: 2, rows: 1, ...target })
    await ui.pointer({ type: 'down', x: 1, y: 0, button: 'left', ...target })
    await ui.pointer({ type: 'up', x: 1, y: 0, button: 'left', ...target })

    expect(opened).toEqual(['/work/many0.img'])
  })

  test('a sent file is not read again after 64 later sends', async ($, on) => {
    engineRow(on)
    const reads: string[] = []
    on('fs.read', ($, e) => {
      reads.push(e.path)

      return { value: { base64: TINY_PNG } } as never
    })
    const draw = (id: string) =>
      $.ui.mount({
        plugin: 'inline-images',
        surface: 'terminal',
        component: 'ToolResult',
        requestId: id,
        props: {
          tool_use_id: id,
          tool: 'SendUserFile',
          output: { attachments: [{ path: `/tmp/${id}.png`, isImage: true, media_type: 'image/png' }] },
          isErrored: false,
        },
        viewport: VIEWPORT,
      })

    const first = await draw('sent0')

    for (let at = 1; at < 65; at++) {
      await draw(`sent${at}`)
    }

    await first.unmount()
    await draw('sent0')

    expect(reads.filter(path => path === '/tmp/sent0.png')).toHaveLength(1)
  })

  test("an MCP tool's image blocks draw under its row, each named for the tool", async ($, on) => {
    engineRow(on)
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: TINY_PNG } }

    const ui = await mountRow($, {
      ...readRow('mcp', 'image/png', TINY_PNG),
      tool: 'mcp__shots__screenshot',
      output: [{ type: 'text', text: 'two shots' }, image, image],
    })

    expect((await ui.findAll({ type: 'Image' })).map(found => found.props.alt)).toEqual([
      'screenshot 1 · 16×12',
      'screenshot 2 · 16×12',
    ])
  })

  test('an image pasted into a prompt draws under it', async ($, on) => {
    engineRow(on)
    on('session.messages', () => ({
      value: [
        { role: 'user' as const, content: [{ type: 'text', text: 'earlier' }] },
        {
          role: 'user' as const,
          content: [
            { type: 'text', text: '[Image #1] what is this?' },
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: TINY_JPEG } },
          ],
        },
      ],
    }))

    const ui = await $.ui.mount({
      plugin: 'inline-images',
      surface: 'terminal',
      component: 'UserMessage',
      requestId: 'message-1',
      props: { text: '[Image #1] what is this?', origin: { kind: 'composer' }, isExpanded: false },
      viewport: VIEWPORT,
    })

    expect((await ui.find({ type: 'Image' }))?.props.alt).toBe('Image #1 · 16×12')
    expect((await ui.find({ type: 'Button' }))?.key).toBe('message-1#0')
  })

  test('a prompt whose message is not stored yet draws its row alone', async ($, on) => {
    engineRow(on)
    on('session.messages', () => ({ value: [] }))

    const ui = await $.ui.mount({
      plugin: 'inline-images',
      surface: 'terminal',
      component: 'UserMessage',
      props: { text: '[Image #1] what is this?', origin: { kind: 'composer' }, isExpanded: false },
      viewport: VIEWPORT,
    })

    expect(await ui.drawn()).toMatchObject({ type: 'Text', children: ['engine UserMessage'] })
  })

  test('the session registers /images', async ($, on) => {
    const registered: string[] = []
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    on('command.register', ($, e) => {
      registered.push(e.name)

      return { value: { command: e.name } }
    })

    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })

    expect(registered).toEqual(['images'])
  })

  test('/images off draws every row alone, and /images turns them back on', async ($, on) => {
    engineRow(on)
    const run = (args: string) => $.command.run({ command: 'images', args, origin: { kind: 'composer' }, presentation: PRESENTATION })

    expect((await run('off')).text).toBe('Pictures are off for this session.')

    const ui = await mountRow($, readRow('off', 'image/png', TINY_PNG))

    expect(await ui.drawn()).toMatchObject({ type: 'Text', children: ['engine ToolUse'] })
    expect((await run('')).text).toBe('Pictures are on.')
    expect(await ui.find({ type: 'Image' })).toBeDefined()
  })

  test('/images with another argument says how to use it and changes nothing', async ($, on) => {
    engineRow(on)
    const { text } = await $.command.run({
      command: 'images',
      args: 'maybe',
      origin: { kind: 'composer' },
      presentation: PRESENTATION,
    })

    expect(text).toBe('Usage: /images [on|off]. "maybe" is neither.')
    expect(await (await mountRow($, readRow('kept', 'image/png', TINY_PNG))).find({ type: 'Image' })).toBeDefined()
  })

  test('an expanded group leaves the pictures to its rows', async ($, on) => {
    engineRow(on)
    const ui = await $.ui.mount({
      plugin: 'inline-images',
      surface: 'terminal',
      component: 'ToolGroup',
      props: { calls: [readRow('one', 'image/png', TINY_PNG)], isActive: false, isExpanded: true },
      viewport: VIEWPORT,
    })

    expect(await ui.findAll({ type: 'Image' })).toEqual([])
  })
})
