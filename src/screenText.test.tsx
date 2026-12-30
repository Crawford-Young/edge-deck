import type { NodeProps } from '@xyflow/react'
import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetFlow, setZoom } from '../tests/xyflow-mock'
import type { ObsState } from './api'
import { AgentsPanel } from './code/AgentsPanel'
import { GitHubPanel } from './code/GitHubPanel'
import { AgentNode, type AgentFlowNode } from './code/graph/AgentNode'
import { CloudNode, type CloudFlowNode } from './code/graph/CloudNode'
import { NeedsYouPanel } from './code/NeedsYouPanel'
import { useGithub } from './code/useGithub'
import { ChatList } from './stream/ChatList'
import { EventList } from './stream/EventList'
import { ObsPanel } from './stream/ObsPanel'

// Names, titles and messages come in any script: each takes its direction from its own text, so a
// right-to-left one is cut at its end and reads in order. happy-dom has no layout or bidi, so
// these check the markup that does it; the drawing is browser QA.

vi.mock('@xyflow/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@xyflow/react')>()),
  ...(await import('../tests/xyflow-mock')),
}))
vi.mock('./code/useGithub', () => ({ useGithub: vi.fn() }))

afterEach(resetFlow)

const NAME = 'שלום עולם placeholder'

/** `el` takes its direction from its text and is the box that truncates. */
const expectOwnCut = (el: HTMLElement) => {
  expect(el).toHaveAttribute('dir', 'auto')
  expect(el).toHaveClass('truncate')
}

describe('right-to-left text', () => {
  it('cuts a waiting name at its own end and reads its reason in order', () => {
    const waitingFor = 'אישור bun run test (2)?'
    render(
      <NeedsYouPanel
        waits={[{ label: NAME, waitingFor, sinceMs: 0, focus: null, source: 'local', url: null }]}
      />,
    )
    expectOwnCut(screen.getByText(NAME))
    expect(screen.getByText(waitingFor)).toHaveAttribute('dir', 'auto')
  })

  it('does the same for a GitHub title', () => {
    // The fields of a whole GitHub answer that counts its matches; spread in, so that the mock
    // typechecks against a `GithubState` with or without them.
    const whole = { prTotal: 0, issueTotal: 1, partial: false }
    vi.mocked(useGithub).mockReturnValue({
      ...whole,
      status: 'ok',
      prs: [],
      issues: [{ repo: 'octo/widgets', number: 1, title: NAME, url: 'https://example.test/1' }],
    })
    render(<GitHubPanel />)
    expectOwnCut(screen.getByText(NAME))
  })

  const agentNode = (dense: boolean) => {
    const agent = {
      id: 1,
      parent: null,
      kind: 'orchestrator',
      role: null,
      chargeKey: null,
      name: NAME,
      state: 'working',
      costUsd: null,
      contextPct: null,
      depth: 0,
      focus: null,
    }
    const props = { data: { agent, dense, childCount: 0 } } as unknown as NodeProps<AgentFlowNode>
    return render(<AgentNode {...props} />)
  }

  const cloudNode = (dense: boolean) => {
    const node = {
      id: 1,
      title: NAME,
      status: 'working',
      model: null,
      url: null,
      depth: 0,
    }
    const props = { data: { node, dense, childCount: 0 } } as unknown as NodeProps<CloudFlowNode>
    return render(<CloudNode {...props} />)
  }

  describe.each([
    ['a local agent', agentNode],
    ['a cloud session', cloudNode],
  ])('on %s', (_, draw) => {
    it('cuts the name under a normal node at its own end', () => {
      draw(false)
      const name = screen.getByText(NAME)
      expectOwnCut(name)
      expect(name).toHaveClass('block')
    })

    it('cuts a dense label at its own end', () => {
      setZoom(1)
      const { container } = draw(true)
      const label = container.querySelector<HTMLElement>('[aria-hidden="true"] > .truncate')
      expect(label).toHaveTextContent(NAME)
      expectOwnCut(label as HTMLElement)
    })
  })

  it('cuts a follower name at its own end, on the row’s one line', () => {
    render(
      <EventList events={[{ id: 'f', kind: 'follow', user: NAME, detail: 'Follow', atMs: 0 }]} />,
    )
    const name = screen.getByText(NAME)
    expectOwnCut(name)
    expect(name).toHaveClass('inline-block', 'max-w-full')
  })

  it('keeps a chat name and its message apart, each in its own direction', () => {
    render(
      <ChatList
        chat={[{ id: '1', user: NAME, color: null, text: 'مرحبا!', mention: false, atMs: 0 }]}
      />,
    )
    expect(screen.getByText(NAME).tagName).toBe('BDI')
    const text = screen.getByText('مرحبا!')
    expect(text).toHaveAttribute('dir', 'auto')
    expect(text.tagName).toBe('SPAN')
  })

  it('cuts the reason the cloud is unavailable at its own end', () => {
    const reason = 'לא ניתן לקרוא (HTTP 502).'
    render(
      <AgentsPanel
        islands={[]}
        liveAgents={0}
        cloud={{
          status: 'unavailable',
          reason,
          writtenAtMs: null,
          liveCloud: 0,
          islands: [],
        }}
        tabChoice={{ tab: 'cloud', settled: true }}
      />,
    )
    const el = screen.getByText(reason)
    expectOwnCut(el)
    expect(el).toHaveClass('min-w-0')
    expect(el.parentElement).toHaveTextContent(`Cloud roster unavailable: ${reason}`)
  })
})

describe('a long scene name', () => {
  it('wraps inside its button, which stays at least 96px', () => {
    const scene = 'Placeholder scene with a name far too long for one button'
    const obs: ObsState = {
      connection: 'connected',
      streaming: false,
      streamDropped: false,
      reconnecting: false,
      recording: false,
      streamPending: null,
      recordPending: null,
      refusal: null,
      scenes: [scene],
      programScene: null,
      mic: null,
      desktop: null,
      health: null,
    }
    render(<ObsPanel obs={obs} />)
    expect(screen.getByRole('button', { name: scene })).toHaveClass(
      'max-w-full',
      'whitespace-normal',
      'wrap-anywhere',
      'h-auto',
      'min-h-24',
    )
  })
})
