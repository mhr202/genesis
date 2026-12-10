import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'genesis-look', component: 'Pane', requestId: 'genesis-look-gallery',
  props: { title: 'Genesis card styles', isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const

test('the gallery draws every card as an image on desktop', async ($) => {
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Svg' })).toBeTruthy()
  await ui.unmount()
})

const ROW = { tool_use_id: 't1', tool: 'mcp__genesis-actions__post_feed', input: { agent: 'atlas', text: 'Plan written.' }, isRunning: false, isErrored: false, isInterrupted: false }

test('a Genesis tool row gets an image card on desktop', async ($) => {
  const ui = await $.ui.mount({ plugin: 'genesis-look', surface: 'desktop', component: 'ToolUse', props: ROW })
  expect(await ui.find({ type: 'Svg' })).toBeTruthy()
  await ui.unmount()
})

test('a Genesis tool row gets a text card on the terminal', async ($) => {
  const ui = await $.ui.mount({ plugin: 'genesis-look', surface: 'terminal', component: 'ToolUse', props: ROW })
  expect(await ui.find({ type: 'Text', text: /Plan written/ })).toBeTruthy()
  await ui.unmount()
})

test('other tools keep their own row untouched', async ($) => {
  const ui = await $.ui.mount({ plugin: 'genesis-look', surface: 'desktop', component: 'ToolUse',
    props: { tool_use_id: 't2', tool: 'Bash', input: { command: 'ls' }, isRunning: false, isErrored: false, isInterrupted: false } })
  expect(await ui.find({ type: 'Svg' })).toBeFalsy()
  await ui.unmount()
})
