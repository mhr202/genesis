export type Venture = { sprintId: string; name: string; idea: string | null; folder: string | null; mode?: string | null }

declare module 'claude-code' {
  interface PluginState {
    'genesis-look': { venture: Venture | null; stage: number; isHidden: boolean }
  }
}
