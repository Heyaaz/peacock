import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { ProductivityService, type ProductivitySource } from './productivity-service.js'
import type { AgentSession, TranscriptItem } from '../shared/agent-contract.js'

const session = (id: string, title: string): AgentSession => ({ id, title, subtitle: '', workspace: '/workspace', runtime: 'gjc', status: 'idle', updatedAt: '', pinned: false, unread: false, accent: '', ownership: 'gajae', attachment: 'attached' })
const item = (id: string, kind: string, text: string): TranscriptItem => ({ id, kind, sessionId: 's1', content: text, role: 'user', createdAt: '' } as unknown as TranscriptItem)

function source(items: TranscriptItem[] = [item('m1', 'message', 'alpha searchable')]): ProductivitySource {
  return { listSessions: async () => [session('s1', 'First')], getTranscript: async () => items }
}

describe('ProductivityService', () => {
  it('rejects private addresses and extracts metadata with injected transport', async () => {
    const transport = async () => ({ statusCode: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: [new TextEncoder().encode('<title>Hello &amp; Gajae</title><meta name="description" content="Desc">')] })
    const service = new ProductivityService(source(), ':memory:', { resolver: async () => ['127.0.0.1'], transport })
    await expect(service.previewLink('https://example.com')).rejects.toThrow('private')
    const publicService = new ProductivityService(source(), ':memory:', { resolver: async () => ['93.184.216.34'], transport })
    await expect(publicService.previewLink('https://example.com')).resolves.toMatchObject({ title: 'Hello & Gajae', description: 'Desc', siteName: 'example.com' })
    const reservedService = new ProductivityService(source(), ':memory:', { resolver: async () => ['203.0.113.9'], transport })
    await expect(reservedService.previewLink('https://example.com')).rejects.toThrow('private')
    const mixedService = new ProductivityService(source(), ':memory:', { resolver: async () => ['93.184.216.34', '10.0.0.1'], transport })
    await expect(mixedService.previewLink('https://example.com')).rejects.toThrow('private')
    const binaryService = new ProductivityService(source(), ':memory:', { resolver: async () => ['93.184.216.34'], transport: async () => ({ statusCode: 200, headers: { 'content-type': 'application/octet-stream' }, body: [] }) })
    await expect(binaryService.previewLink('https://example.com')).rejects.toThrow('HTML')
  })

  it('decodes out-of-range numeric entities without failing the preview', async () => {
    const transport = async () => ({ statusCode: 200, headers: { 'content-type': 'text/html' }, body: [new TextEncoder().encode('<title>Valid &#99999999; &#x110000; &#65; &#x1F600;</title>')] })
    const service = new ProductivityService(source(), ':memory:', { resolver: async () => ['93.184.216.34'], transport })
    await expect(service.previewLink('https://example.com')).resolves.toMatchObject({ title: 'Valid \uFFFD \uFFFD A 😀' })
  })

  it('keeps the deadline active while a response body is stalled and closes the body', async () => {
    vi.useFakeTimers()
    const returnBody = vi.fn(async () => ({ done: true as const, value: undefined }))
    let aborted = false
    const service = new ProductivityService(source(), ':memory:', {
      resolver: async () => ['93.184.216.34'],
      transport: async (_url, _address, signal) => {
        signal.addEventListener('abort', () => { aborted = true }, { once: true })
        return {
          statusCode: 200,
          headers: { 'content-type': 'text/html' },
          body: { [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<Uint8Array>>(() => undefined), return: returnBody }) },
        }
      },
    })
    try {
      const preview = service.previewLink('https://example.com')
      const rejected = expect(preview).rejects.toThrow('timed out')
      await vi.advanceTimersByTimeAsync(8_000)
      await rejected
      expect(aborted).toBe(true)
      expect(returnBody).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('indexes kinds, rebuilds idempotently, and safely handles FTS input', async () => {
    const service = new ProductivityService(source([item('m1', 'message', 'alpha'), item('t1', 'tool', 'alpha tool')]), ':memory:')
    await service.rebuildSearch(); await service.rebuildSearch()
    const results = await service.searchTranscripts('alpha OR *', 10)
    expect(results.map(result => result.itemId).sort()).toEqual(['m1', 't1'])
    expect(results[0]).toMatchObject({ sessionId: 's1', sessionTitle: 'First', workspace: '/workspace' })
  })

  it('shares one rebuild across parallel searches', async () => {
    let releaseTranscript!: (items: TranscriptItem[]) => void
    let transcriptCalls = 0
    const items = new Promise<TranscriptItem[]>(resolve => { releaseTranscript = resolve })
    const searchSource: ProductivitySource = {
      listSessions: async () => [session('s1', 'First')],
      getTranscript: async () => { transcriptCalls++; return items },
    }
    const service = new ProductivityService(searchSource, ':memory:')

    const first = service.searchTranscripts('alpha')
    const second = service.searchTranscripts('alpha')
    await Promise.resolve()
    expect(transcriptCalls).toBe(1)
    releaseTranscript([item('m1', 'message', 'alpha searchable')])
    await expect(Promise.all([first, second])).resolves.toEqual(expect.arrayContaining([
      expect.arrayContaining([expect.objectContaining({ itemId: 'm1' })]),
      expect.arrayContaining([expect.objectContaining({ itemId: 'm1' })]),
    ]))
  })

  it('retains invalidation that arrives while rebuilding', async () => {
    let releaseFirstTranscript!: (items: TranscriptItem[]) => void
    let transcriptCalls = 0
    let currentItems = [item('old', 'message', 'alpha old')]
    const searchSource: ProductivitySource = {
      listSessions: async () => [session('s1', 'First')],
      getTranscript: async () => {
        transcriptCalls++
        if (transcriptCalls === 1) return new Promise(resolve => { releaseFirstTranscript = resolve })
        return currentItems
      },
    }
    const service = new ProductivityService(searchSource, ':memory:')
    const firstSearch = service.searchTranscripts('alpha')
    await Promise.resolve()
    currentItems = [item('new', 'message', 'alpha new')]
    service.invalidateSearch()
    releaseFirstTranscript([item('old', 'message', 'alpha old')])
    await firstSearch

    await expect(service.searchTranscripts('alpha')).resolves.toEqual([
      expect.objectContaining({ itemId: 'new' }),
    ])
    expect(transcriptCalls).toBe(2)
  })

  it("reindexes only the invalidated session", async () => {
    const reads = new Map([["s1", 0], ["s2", 0]]);
    const s1Items = [item("m1", "message", "alpha first")];
    const s2Items = [{ ...item("m2", "message", "alpha second"), sessionId: "s2" }];
    const searchSource: ProductivitySource = {
      listSessions: async () => [session("s1", "First"), session("s2", "Second")],
      getTranscript: async (sessionId) => {
        reads.set(sessionId, (reads.get(sessionId) ?? 0) + 1);
        return sessionId === "s1" ? s1Items : s2Items;
      },
    };
    const service = new ProductivityService(searchSource, ":memory:");
    await expect(service.searchTranscripts("alpha", 10)).resolves.toHaveLength(2);
    expect(reads).toEqual(new Map([["s1", 1], ["s2", 1]]));

    reads.set("s1", 0);
    reads.set("s2", 0);
    s1Items.splice(0, 1, item("m3", "message", "alpha changed"));
    service.invalidateSearch("s1");
    const incremental = await service.searchTranscripts("alpha", 10);
    // The unchanged session's rows are retained without reading its transcript.
    expect(reads).toEqual(new Map([["s1", 1], ["s2", 0]]));
    expect(incremental.map((result) => result.itemId).sort()).toEqual(["m2", "m3"]);

    reads.set("s1", 0);
    service.invalidateSearch();
    await expect(service.searchTranscripts("alpha", 10)).resolves.toHaveLength(2);
    expect(reads).toEqual(new Map([["s1", 1], ["s2", 1]]));
  });

  it("yields the main thread while rebuilding a large index", async () => {
    const items = Array.from({ length: 1200 }, (_value, index) =>
      item(`m${index}`, "message", `alpha ${index}`),
    );
    const service = new ProductivityService(source(items), ":memory:");
    let yielded = false;
    const timer = setTimeout(() => {
      yielded = true;
    }, 0);
    await service.rebuildSearch();
    clearTimeout(timer);
    // The rebuild used to insert every row in one synchronous pass, so no timer
    // could run until it had finished.
    expect(yielded).toBe(true);
    await expect(service.searchTranscripts("alpha", 5)).resolves.toHaveLength(5);
  });

  it("reports a failed rebuild instead of serving the stale index", async () => {
    let failing = false;
    const rebuildSource: ProductivitySource = {
      listSessions: async () => [session("s1", "First")],
      getTranscript: async () => {
        if (failing) throw new Error("transcript read failed");
        return [item("m1", "message", "alpha searchable")];
      },
    };
    const service = new ProductivityService(rebuildSource, ":memory:");
    await service.rebuildSearch();
    await expect(service.searchTranscripts("alpha", 10)).resolves.toHaveLength(1);

    failing = true;
    service.invalidateSearch();
    // A stale complete index is not a successful answer to this search: the failed
    // refresh is reported, and the next search retries it.
    await expect(service.searchTranscripts("alpha", 10)).rejects.toThrow(
      "transcript read failed",
    );
    failing = false;
    await expect(service.searchTranscripts("alpha", 10)).resolves.toEqual([
      expect.objectContaining({ itemId: "m1" }),
    ]);
  });

  it("reports a first-index failure instead of resolving with no results", async () => {
    const failingSource: ProductivitySource = {
      listSessions: async () => {
        throw new Error("session list failed");
      },
      getTranscript: async () => [],
    };
    const service = new ProductivityService(failingSource, ":memory:");
    await expect(service.searchTranscripts("alpha", 10)).rejects.toThrow(
      "session list failed",
    );
  });

  describe('searchSessions', () => {
    const chat = (id: string, role: 'user' | 'assistant', text: string): TranscriptItem => ({ id, kind: 'message', sessionId: 's1', role, content: text, createdAt: '' }) as TranscriptItem
    const tool = { id: 't1', kind: 'tool', sessionId: 's1', name: 'bash', description: 'run the unique-tool-word', status: 'completed' } as unknown as TranscriptItem
    const conversation = [
      chat('u1', 'user', 'Fix the login bug before Friday'),
      tool,
      chat('a1', 'assistant', 'The login bug is fixed'),
      chat('u2', 'user', 'Now publish the staging build'),
      chat('a2', 'assistant', 'Done. The staging build is live'),
    ]
    const service = (items: TranscriptItem[] = conversation, title = 'Release plan') => new ProductivityService({ listSessions: async () => [session('s1', title)], getTranscript: async () => items }, ':memory:')

    it('finds a session by its title, its first user message and its last message', async () => {
      const search = service()
      expect(await search.searchSessions('release')).toEqual([expect.objectContaining({ sessionId: 's1', field: 'title', preview: { before: '', match: 'Release', after: ' plan' } })])
      const first = await search.searchSessions('friday')
      expect(first).toEqual([expect.objectContaining({ field: 'firstMessage', itemId: 'u1', sessionTitle: 'Release plan', workspace: '/workspace' })])
      expect(first[0]!.preview.match).toBe('Friday')
      expect(await search.searchSessions('live')).toEqual([expect.objectContaining({ field: 'lastMessage', itemId: 'a2' })])
    })

    it('does not look at the middle of the conversation, at tool rows or at the folder', async () => {
      const search = service()
      // the second user message, the first reply and a tool row are all in the transcript index, not in this one
      expect(await search.searchSessions('publish')).toEqual([])
      expect(await search.searchSessions('unique-tool-word')).toEqual([])
      expect(await search.searchSessions('workspace')).toEqual([])
      expect((await search.searchTranscripts('unique-tool-word', 5)).map(result => result.itemId)).toEqual(['t1'])
    })

    it('finds nothing for a query of one character', async () => {
      const search = service()
      expect(await search.searchSessions('l')).toEqual([])
      expect(await search.searchSessions(' f ')).toEqual([])
      expect(await search.searchSessions('log')).toHaveLength(1)
    })

    it('wants every word in one place and lists a title before a message', async () => {
      const search = service()
      expect(await search.searchSessions('login friday')).toEqual([expect.objectContaining({ field: 'firstMessage' })])
      // release is in the title, friday in the first message: no single place has both
      expect(await search.searchSessions('release friday')).toEqual([])

      const two = new ProductivityService({
        listSessions: async () => [session('s1', 'Notes'), session('s2', 'Staging checklist')],
        getTranscript: async (id) => id === 's1'
          ? [{ ...chat('m1', 'user', 'check the staging server'), sessionId: 's1' } as TranscriptItem]
          : [{ ...chat('m2', 'user', 'hello'), sessionId: 's2' } as TranscriptItem],
      }, ':memory:')
      expect((await two.searchSessions('staging')).map(hit => [hit.sessionId, hit.field])).toEqual([['s2', 'title'], ['s1', 'firstMessage']])
    })

    it('follows the transcript when a session is invalidated, and drops a session that went away', async () => {
      let items = conversation
      let sessions = [session('s1', 'Release plan'), session('s2', 'Other')]
      const search = new ProductivityService({ listSessions: async () => sessions, getTranscript: async (id) => id === 's1' ? items : [] }, ':memory:')
      expect(await search.searchSessions('live')).toHaveLength(1)

      items = [...conversation, chat('u3', 'user', 'Thanks, that is all')]
      expect(await search.searchSessions('thanks')).toEqual([])
      search.invalidateSearch('s1')
      expect(await search.searchSessions('thanks')).toEqual([expect.objectContaining({ field: 'lastMessage', itemId: 'u3' })])
      expect(await search.searchSessions('live')).toEqual([])

      sessions = [session('s2', 'Other')]
      search.invalidateSearch('s1')
      expect(await search.searchSessions('thanks')).toEqual([])
      expect(await search.searchSessions('friday')).toEqual([])
    })

    it('keeps the long text it reads bounded and honours the limit', async () => {
      const huge = 'x'.repeat(50_000)
      const rows = Array.from({ length: 30 }, (_, index) => session(`s${index}`, `Plan ${index}`))
      const search = new ProductivityService({
        listSessions: async () => rows,
        getTranscript: async (id) => [{ ...chat(`m-${id}`, 'user', `${huge} needle`), sessionId: id } as TranscriptItem],
      }, ':memory:')
      // the word sits past the part of the message the digest keeps
      expect(await search.searchSessions('needle')).toEqual([])
      expect(await search.searchSessions('plan', 5)).toHaveLength(5)
      expect(await search.searchSessions('plan', 500)).toHaveLength(30)
    })

    it('adds the digest to an index file an older version wrote', async () => {
      const directory = mkdtempSync(path.join(tmpdir(), 'gjc-search-digest-'))
      try {
        const dbPath = path.join(directory, 'search.sqlite')
        const old = new DatabaseSync(dbPath)
        old.exec('CREATE TABLE productivity_search (itemId TEXT NOT NULL, sessionId TEXT NOT NULL, sessionTitle TEXT NOT NULL, workspace TEXT NOT NULL, kind TEXT NOT NULL, displayText TEXT NOT NULL, searchText TEXT NOT NULL, PRIMARY KEY (sessionId, itemId))')
        old.exec("INSERT INTO productivity_search VALUES ('m0','s1','Release plan','/workspace','message','message stale','stale')")
        old.close()
        const search = new ProductivityService({ listSessions: async () => [session('s1', 'Release plan')], getTranscript: async () => conversation }, dbPath)
        // a fresh run rebuilds from the transcripts, which is when the digest table gets its rows
        expect(await search.searchSessions('friday')).toEqual([expect.objectContaining({ field: 'firstMessage', itemId: 'u1' })])
        expect(await search.searchTranscripts('stale', 5)).toEqual([])
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    })

    it('does not rebuild the transcript rows to answer, beyond the shared index', async () => {
      let reads = 0
      const search = new ProductivityService({ listSessions: async () => [session('s1', 'Release plan')], getTranscript: async () => { reads++; return conversation } }, ':memory:')
      await search.searchSessions('release')
      await search.searchSessions('friday')
      await search.searchTranscripts('login')
      // one pass over the transcript fills both the rows and the digests
      expect(reads).toBe(1)
    })
  })

  it('rebuilds an unreadable index instead of taking the app down with it', async () => {
    // The search index is derived data -- every row is reconstructed from the
    // transcripts. It used to throw straight out of the constructor, which runs at
    // module scope during startup, so a damaged cache meant no window opened at all.
    // `DatabaseSync` also opens lazily, so the failure only surfaces once a
    // statement runs; applying the schema is what proves the file is usable.
    const directory = mkdtempSync(path.join(tmpdir(), 'gjc-search-index-'))
    const warn = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const dbPath = path.join(directory, 'productivity.sqlite')
      writeFileSync(dbPath, 'not a database, just bytes')

      const service = new ProductivityService(source(), dbPath)
      await service.rebuildSearch()
      await expect(service.searchTranscripts('alpha', 10)).resolves.toHaveLength(1)
      // The damaged file is kept for diagnosis rather than silently destroyed.
      expect(existsSync(`${dbPath}.corrupt`)).toBe(true)
    } finally {
      warn.mockRestore()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('keeps a healthy index across reopens', async () => {
    // The recovery path must not fire for a good file: quarantining on every start
    // would throw away the index each launch and rebuild it from every transcript.
    const directory = mkdtempSync(path.join(tmpdir(), 'gjc-search-keep-'))
    try {
      const dbPath = path.join(directory, 'productivity.sqlite')
      const first = new ProductivityService(source(), dbPath)
      await first.rebuildSearch()

      const second = new ProductivityService(source(), dbPath)
      await expect(second.searchTranscripts('alpha', 10)).resolves.toHaveLength(1)
      expect(existsSync(`${dbPath}.corrupt`)).toBe(false)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('searches Claude Code and omp transcripts but no shell or codex, and notices a transcript that grew unannounced', async () => {
    const herdr = (id: string, agentKind: AgentSession['agentKind'], title: string): AgentSession => ({ ...session(id, title), runtime: 'herdr', agentKind })
    const rows: Record<string, TranscriptItem[]> = {
      'terminal-claude': [item('c1', 'message', 'claude reviewed the parser')],
      'terminal-omp': [item('o1', 'message', 'omp reviewed the lexer')],
      'terminal-shell': [item('x1', 'message', 'shell reviewed nothing')],
      'terminal-codex': [item('k1', 'message', 'codex reviewed nothing')],
    }
    const revisions: Record<string, string> = { 'terminal-claude': 'a', 'terminal-omp': 'a' }
    const read = vi.fn(async (id: string) => rows[id] ?? [])
    const service = new ProductivityService({
      listSessions: async () => [session('s1', 'First'), herdr('terminal-claude', 'claude', 'Claude 작업'), herdr('terminal-omp', 'omp', 'omp 작업'), herdr('terminal-shell', 'shell', '셸'), herdr('terminal-codex', 'codex', 'Codex')],
      getTranscript: async (id) => (id === 's1' ? [item('m1', 'message', 'alpha searchable')] : read(id)),
      getTranscriptRevision: async (id) => revisions[id],
    }, ':memory:')
    expect((await service.searchTranscripts('reviewed')).map((hit) => hit.sessionId).sort()).toEqual(['terminal-claude', 'terminal-omp'])
    expect(read).not.toHaveBeenCalledWith('terminal-shell')
    expect(read).not.toHaveBeenCalledWith('terminal-codex')
    // nothing announced the new row: the revision check finds it
    rows['terminal-claude'] = [...rows['terminal-claude']!, item('c2', 'message', 'claude found a regression')]
    revisions['terminal-claude'] = 'b'
    read.mockClear()
    await new Promise((resolve) => setTimeout(resolve, 1050))
    expect((await service.searchTranscripts('regression')).map((hit) => hit.itemId)).toEqual(['c2'])
    expect(read.mock.calls.map(([id]) => id)).toEqual(['terminal-claude'])
  })

  it('searches an omp chat and notices its session file grew while no window followed it (design §10)', async () => {
    const id = 'omp-0f8fad5b-d9cb-469f-a165-70867728950e'
    const chat: AgentSession = { ...session(id, 'omp 채팅'), runtime: 'omp-rpc', agentKind: 'omp' }
    const rows: Record<string, TranscriptItem[]> = { [id]: [item('r1', 'message', 'omp planned the lexer')] }
    const revisions: Record<string, string> = { [id]: 'a' }
    const read = vi.fn(async (sessionId: string) => rows[sessionId] ?? [])
    const service = new ProductivityService({
      listSessions: async () => [chat],
      getTranscript: read,
      getTranscriptRevision: async (sessionId) => revisions[sessionId],
    }, ':memory:')
    expect((await service.searchTranscripts('lexer')).map((hit) => hit.sessionId)).toEqual([id])
    rows[id] = [...rows[id]!, item('r2', 'message', 'omp found a regression')]
    revisions[id] = 'b'
    await new Promise((resolve) => setTimeout(resolve, 1050))
    expect((await service.searchTranscripts('regression')).map((hit) => hit.itemId)).toEqual(['r2'])
  })
})
