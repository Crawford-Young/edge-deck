/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// Read from disk: Vitest empties CSS imports, `?raw` included.
const css = readFileSync('src/index.css', 'utf8')

describe('index.css fonts', () => {
  it.each(['@fontsource-variable/geist', '@fontsource-variable/geist-mono'])(
    'bundles %s from the package, not the network',
    (pkg) => {
      expect(css).toContain(`@import '${pkg}';`)
      expect(css).not.toMatch(/https?:\/\//)
    },
  )

  it.each([
    ['--font-sans', "'Geist Variable', system-ui, sans-serif"],
    ['--font-mono', "'Geist Mono Variable', ui-monospace, monospace"],
  ])('binds %s after the library defaults, so it wins', (name, stack) => {
    const bound = css.indexOf(`${name}: ${stack};`)
    expect(bound).toBeGreaterThan(css.indexOf("@import '@crawfordyoung/ui/styles.css';"))
  })
})
