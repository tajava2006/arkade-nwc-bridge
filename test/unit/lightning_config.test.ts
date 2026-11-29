import { describe, expect, test } from 'bun:test'
import { LightningConfigError, parseLightningConfig } from '../../src/lightning_config'

const problems = (raw: unknown): string => {
  try {
    parseLightningConfig(raw)
    return ''
  } catch (e) {
    if (e instanceof LightningConfigError) return e.message
    throw e
  }
}

describe('parseLightningConfig', () => {
  test('absent means Ark-only, not an error', () => {
    expect(parseLightningConfig(undefined)).toBeUndefined()
    expect(parseLightningConfig(null)).toBeUndefined()
  })

  test('a valid block parses, trailing slashes trimmed', () => {
    expect(parseLightningConfig({ arkswapdUrl: 'http://arkswapd:9010/' })).toEqual({ arkswapdUrl: 'http://arkswapd:9010' })
  })

  test('typos and a missing URL refuse, all reported at once', () => {
    const msg = problems({ arkswapdURL: 'http://x' })
    expect(msg).toContain('lightning.arkswapdURL: unknown key')
    expect(msg).toContain('lightning.arkswapdUrl: required')
    expect(problems({ arkswapdUrl: 'arkswapd:9010' })).toContain('lightning.arkswapdUrl: required http(s) URL')
    expect(problems('http://x')).toContain('expected an object')
  })

  test('a solver-era block refuses with the reason, not as a typo (D11)', () => {
    const msg = problems({
      solverUrl: 'http://intent-solver:8787',
      solverCardPath: 'card.json',
      arkswapdUrl: 'http://arkswapd:9010',
      emulatorPubkey: '02' + 'c7'.repeat(32),
    })
    for (const k of ['solverUrl', 'solverCardPath', 'emulatorPubkey']) expect(msg).toContain(`lightning.${k}: no longer used`)
    expect(msg).not.toContain('arkswapdUrl')
  })
})
