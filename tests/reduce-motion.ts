import { vi } from 'vitest'

/** Answer the reduced-motion media query with yes until `vi.restoreAllMocks`. */
export const reduceMotion = () => {
  const real = window.matchMedia.bind(window)
  vi.spyOn(window, 'matchMedia').mockImplementation((query) =>
    query === '(prefers-reduced-motion: reduce)'
      ? ({ matches: true, media: query } as MediaQueryList)
      : real(query),
  )
}
