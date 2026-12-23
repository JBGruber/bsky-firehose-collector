import assert from 'assert'
import { rm, mkdtemp } from 'fs/promises'
import { readdirSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createServer, AddressInfo, Socket } from 'net'
import { describeError, wait } from './src/util/common.js'
import { FallbackLadder } from './src/util/ladder.js'
import {
  recordDrop,
  dropStats,
  dropReason,
  recoveryStats,
} from './src/util/drops.js'
import {
  isPost,
  isLike,
  getOpsByType,
  StreamSubscriptionBase,
} from './src/util/subscription.js'
import { lexicons, ids } from './src/lexicon/lexicons.js'
import { CID } from 'multiformats/cid'
import { SpillWriter, pendingSpillFiles, spillFloorBytes } from './src/util/spill.js'
import { DeadLetterWriter } from './src/util/deadLetter.js'
import { FirehoseSubscription } from './src/subscription.js'
import { BlockMap, blocksToCarFile } from '@atproto/repo'
import { jsonToLex } from '@atproto/lexicon'
// not direct dependencies, but always installed with @atproto/repo; only
// needed here, to build commits the way a PDS would
import { cidForCbor } from '@atproto/lex-data'
import { encode } from '@atproto/lex-cbor'
import { MessageFrame } from '@atproto/xrpc-server'
// the server side of the R1.2 checks; installed with @atproto/ws-client
import { WebSocketServer } from 'ws'
import { get } from 'http'
import { retryUntilDone, startupState } from './src/util/startup.js'
import { startHealthServer } from './src/util/health.js'
import { BatchWriter } from './src/util/batchWriter.js'

let failures = 0
const check = (name: string, fn: () => void | Promise<void>) =>
  Promise.resolve()
    .then(fn)
    .then(() => console.log(`  ok   ${name}`))
    .catch((err) => {
      failures++
      console.log(`  FAIL ${name}: ${err.message}`)
    })

const run = async () => {
  console.log('B13 -- abort-aware wait')
  await check('resolves on the timer when no signal is given', async () => {
    const t = Date.now()
    await wait(60)
    assert.ok(Date.now() - t >= 55, `returned after ${Date.now() - t}ms`)
  })
  await check('resolves immediately when the signal is already aborted', async () => {
    const ac = new AbortController()
    ac.abort()
    const t = Date.now()
    await wait(300_000, ac.signal)
    assert.ok(Date.now() - t < 50, `took ${Date.now() - t}ms`)
  })
  await check('resolves when the signal aborts mid-wait', async () => {
    const ac = new AbortController()
    const t = Date.now()
    setTimeout(() => ac.abort(), 40)
    await wait(300_000, ac.signal)
    const dt = Date.now() - t
    assert.ok(dt >= 35 && dt < 400, `took ${dt}ms`)
  })
  await check('does not leave the event loop alive after an abort', async () => {
    // the timer must be cleared, or node would sit here for five minutes
    const ac = new AbortController()
    const p = wait(300_000, ac.signal)
    ac.abort()
    await p
  })

  console.log('Part D -- ladder')
  const changes: string[] = []
  const ladder = new FallbackLadder({
    shedLikesLagMs: 60_000,
    shedRepostsLagMs: 300_000,
    spillLagMs: 900_000,
    recoverAfterMs: 120_000,
    probeMs: 15_000,
    catchUpWithinMs: 1_800_000,
    onChange: (c) => changes.push(`${c.from}->${c.to}`),
  })
  // lag that is not improving: the probe window sees no drop, so it sheds
  const stuck = (l: FallbackLadder, lagMs: number, t0: number) => {
    l.update(lagMs, false, t0)
    l.update(lagMs, false, t0 + 16_000)
  }
  await check('starts normal, collecting everything', () => {
    assert.equal(ladder.name, 'normal')
    assert.ok(ladder.collectLikes && ladder.collectReposts && !ladder.spilling)
    assert.deepEqual(ladder.streams, ['posts','deletions','media','accounts','reposts','likes'])
  })
  await check('does not shed on the first sight of lag -- it watches the trend first', () => {
    ladder.update(61_000, false, 0)
    assert.equal(ladder.name, 'normal', 'one sample is not evidence of overload')
  })
  await check('sheds likes above 60s once lag proves it is not improving', () => {
    ladder.update(61_000, false, 16_000)
    assert.equal(ladder.name, 'shed_likes')
    assert.equal(ladder.collectLikes, false)
    assert.equal(ladder.collectReposts, true)
    assert.deepEqual(ladder.streams, ['posts','deletions','media','accounts','reposts'])
  })
  await check('escalates straight past a rung when lag jumps and stays put', () => {
    stuck(ladder, 901_000, 20_000)
    assert.equal(ladder.name, 'spill')
    assert.ok(ladder.spilling && !ladder.collectLikes && !ladder.collectReposts)
  })
  await check('does not step back up until lag has stayed down', () => {
    ladder.update(10_000, false, 40_000)     // below, clock starts
    assert.equal(ladder.name, 'spill')
    ladder.update(10_000, false, 130_000)    // 90s later, not yet
    assert.equal(ladder.name, 'spill')
    ladder.update(10_000, false, 165_000)    // 125s, one rung
    assert.equal(ladder.name, 'shed_reposts')
  })
  await check('steps back up one rung at a time', () => {
    ladder.update(10_000, false, 166_000)
    ladder.update(10_000, false, 295_000)
    assert.equal(ladder.name, 'shed_likes')
    ladder.update(10_000, false, 296_000)
    ladder.update(10_000, false, 425_000)
    assert.equal(ladder.name, 'normal')
    assert.ok(ladder.collectLikes && ladder.collectReposts)
  })
  await check('a cursor replay that is catching up sheds nothing', () => {
    // the real case: a 6m24s restart, replay at ~3x real time, lag falling ~2.3s/s
    const l = new FallbackLadder({ probeMs: 15_000, catchUpWithinMs: 1_800_000 })
    let lag = 388_000
    for (let t = 0; t <= 150_000 && lag > 0; t += 5_000) {
      l.update(Math.max(lag, 0), false, t)
      assert.equal(l.name, 'normal', `shed at t=${t}s with lag ${lag / 1000}s`)
      lag -= 2_300 * 5
    }
    assert.ok(l.collectLikes && l.collectReposts, 'all engagement kept')
  })
  await check('a backlog too deep to clear in time still sheds', () => {
    // three days behind, improving at 2.3s/s -> ~31 hours to clear
    const l = new FallbackLadder({ probeMs: 15_000, catchUpWithinMs: 1_800_000 })
    l.update(259_200_000, false, 0)
    l.update(259_200_000 - 2_300 * 16, false, 16_000)
    assert.equal(l.name, 'spill', 'a backlog that will not clear must still shed')
  })
  await check('a stalled recovery is re-evaluated rather than exempted forever', () => {
    const l = new FallbackLadder({ probeMs: 15_000, catchUpWithinMs: 1_800_000 })
    l.update(450_000, false, 0)
    l.update(350_000, false, 16_000)          // improving fast -> exempt
    assert.equal(l.name, 'normal')
    l.update(350_000, false, 32_000)          // recovery stalls
    l.update(350_000, false, 48_000)
    assert.equal(l.name, 'shed_reposts', 'stalling ends the exemption')
  })
  await check('the recovery margin stops a stream sitting on the threshold flapping', () => {
    const l = new FallbackLadder({ recoverAfterMs: 1_000, probeMs: 15_000 })
    stuck(l, 61_000, 0)
    assert.equal(l.name, 'shed_likes')
    l.update(55_000, false, 20_000)   // below 60s but above 48s
    l.update(55_000, false, 30_000)
    assert.equal(l.name, 'shed_likes')
    l.update(47_000, false, 40_000)
    l.update(47_000, false, 50_000)
    assert.equal(l.name, 'normal')
  })
  await check('a database outage stays separable from lag', () => {
    // the two conditions must not collapse into one rung, or the recovery of
    // the database is invisible while lag holds the stream on rung 3
    const l = new FallbackLadder({ recoverAfterMs: 1_000, probeMs: 15_000 })
    stuck(l, 901_000, 0)
    assert.equal(l.name, 'spill')
    l.update(901_000, true, 20_000)  // database fails while already on rung 3
    assert.equal(l.spilling, true)
    l.update(901_000, false, 25_000) // and comes back, lag unchanged
    assert.equal(l.spilling, true)
    assert.equal(l.lagName, 'spill')
  })
  await check('a database outage spills without shedding anything', () => {
    const seen: string[] = []
    const l = new FallbackLadder({ onChange: (c) => seen.push(`${c.from}->${c.to}`) })
    l.update(0, true, 0)
    assert.equal(l.name, 'spill')
    assert.ok(l.spilling)
    assert.equal(l.collectLikes, true, 'likes must not be shed for a db outage')
    assert.equal(l.collectReposts, true)
    assert.equal(l.lagName, 'normal', 'lag accounts for none of this')
    assert.deepEqual(seen, [], 'a db outage is not a ladder transition -- the stream records it')
    l.update(0, false, 1_000)
    assert.equal(l.name, 'normal')
  })
  await check('every transition was announced', () => {
    assert.deepEqual(changes, [
      'normal->shed_likes',
      'shed_likes->spill',
      'spill->shed_reposts',
      'shed_reposts->shed_likes',
      'shed_likes->normal',
    ])
  })

  console.log('A6 -- drop counters')
  await check('counts by reason and reports the first sighting', () => {
    const first = recordDrop('app.bsky.feed.post: Record/createdAt must be a string')
    const second = recordDrop('app.bsky.feed.post: Record/createdAt must be a string')
    assert.equal(first, true)
    assert.equal(second, false)
    recordDrop('app.bsky.feed.like: Record must have the property "subject"')
    const stats = dropStats()
    assert.equal(stats.total, 3)
    assert.equal(stats.byReason['app.bsky.feed.post: Record/createdAt must be a string'], 2)
  })
  await check('caps distinct reasons so a noisy validator cannot grow the map', () => {
    for (let i = 0; i < 200; i++) recordDrop(`synthetic reason ${i}`)
    const stats = dropStats()
    assert.ok(Object.keys(stats.byReason).length <= 64, `${Object.keys(stats.byReason).length} reasons`)
    assert.ok(stats.byReason['other'] > 0, 'overflow is counted under other')
  })
  await check('dropReason flattens a validation error to one line', () => {
    const r = dropReason('app.bsky.feed.post', new Error('Record/createdAt\n  must be a\tstring'))
    assert.equal(r, 'app.bsky.feed.post: Record/createdAt must be a string')
  })

  console.log('A6 -- malformed records that are kept rather than dropped')
  const validPost = (over: Record<string, unknown> = {}) => ({
    $type: 'app.bsky.feed.post',
    text: 'hello',
    createdAt: '2026-09-09T04:49:04.007Z',
    ...over,
  })
  await check('a well-formed post still validates', () => {
    assert.equal(isPost(validPost()), true)
  })
  await check('keeps a post whose createdAt is not a valid atproto datetime', () => {
    const before = recoveryStats().total
    // the shape actually seen on the wire: no timezone designator at all
    assert.equal(isPost(validPost({ createdAt: '2026-09-09 04:49:04' })), true)
    assert.equal(isPost(validPost({ createdAt: 'yesterday' })), true)
    assert.equal(isPost(validPost({ createdAt: '' })), true)
    assert.equal(recoveryStats().total - before, 3)
  })
  await check('leaves the record untouched, so storage still sees the raw createdAt', () => {
    const post = validPost({ createdAt: 'yesterday' })
    isPost(post)
    assert.equal(post.createdAt, 'yesterday', 'placeholder must not leak into the record')
  })
  await check('still drops a post that is malformed beyond createdAt', () => {
    const before = dropStats().total
    assert.equal(
      isPost(validPost({ createdAt: 'yesterday', text: 'x'.repeat(301) })),
      false,
    )
    assert.equal(dropStats().total - before, 1)
  })
  await check('still drops a like whose subject is missing a cid', () => {
    const before = dropStats().total
    assert.equal(
      isLike({
        $type: 'app.bsky.feed.like',
        createdAt: 'yesterday',
        subject: { uri: 'at://did:plc:abc/app.bsky.feed.post/xyz' },
      }),
      false,
    )
    assert.equal(dropStats().total - before, 1)
  })
  await check('a commit frame survives a since that is not a valid TID', () => {
    // '8' is outside the base32-sortable alphabet a TID is built from; this is
    // the exact value observed on the live firehose.
    const frame = {
      $type: 'com.atproto.sync.subscribeRepos#commit',
      seq: 33459634299,
      rebase: false,
      tooBig: false,
      repo: 'did:plc:kmvb6o6m3rfe4rbqhg3d56bc',
      commit: CID.parse(
        'bafyreidfayvfuwqa7qlnopdjiqrxzs6blmoeu4rujcjtnci5beludirz2a',
      ),
      rev: '3lu2puy3iwbuj',
      since: '3lu2pshxtb8pk',
      blocks: new Uint8Array(0),
      ops: [],
      blobs: [],
      time: '2026-09-09T04:49:04.007Z',
    }
    assert.throws(
      () => lexicons.assertValidXrpcMessage(ids.ComAtprotoSyncSubscribeRepos, frame),
      /since must be a valid TID/,
      'the raw frame is expected to fail validation',
    )
    // nulling the field is what the collector falls back to, and the lexicon
    // declares `since` nullable, so this is the property that makes it safe
    lexicons.assertValidXrpcMessage(ids.ComAtprotoSyncSubscribeRepos, {
      ...frame,
      since: null,
    })
  })

  console.log('Part D -- spill file')
  const dir = await mkdtemp(join(tmpdir(), 'spill-test-'))
  await check('writes one NDJSON line per batch and fsyncs it', async () => {
    const w = await SpillWriter.create(dir, 'wss://bsky.network')
    assert.ok(w)
    const ok = await w!.write({ seq: 42, tables: { post: [{ uri: 'at://a', text: 'x' }] } })
    assert.equal(ok, true)
    await w!.write({ seq: 43, tables: { engagement: [{ uri: 'at://b' }, { uri: 'at://c' }] } })
    assert.equal(w!.rowsWritten, 3)
    assert.equal(w!.linesWritten, 2)
    await w!.close()

    const files = await pendingSpillFiles(dir)
    assert.equal(files.length, 1, `found ${files.join(', ')}`)
    const lines = readFileSync(files[0], 'utf8').trim().split('\n')
    assert.equal(lines.length, 2)
    const first = JSON.parse(lines[0])
    assert.equal(first.v, 1)
    assert.equal(first.seq, 42)
    assert.equal(first.service, 'wss://bsky.network')
    assert.deepEqual(first.tables.post, [{ uri: 'at://a', text: 'x' }])
  })
  await check('an empty batch is a no-op rather than a blank line', async () => {
    const w = await SpillWriter.create(dir, 'wss://empty.example')
    assert.equal(await w!.write({ seq: 1, tables: {} }), true)
    assert.equal(w!.linesWritten, 0)
    await w!.close()
    const files = await pendingSpillFiles(dir)
    assert.equal(files.length, 1, 'no file is created for a batch with no rows')
  })
  await check('an unusable directory disables the fallback instead of throwing', async () => {
    const blocker = join(dir, 'not-a-dir')
    writeFileSync(blocker, 'x')
    const w = await SpillWriter.create(join(blocker, 'sub'), 'wss://x')
    assert.equal(w, null)
  })
  await rm(dir, { recursive: true, force: true })

  console.log('R1.1 -- a bad event is set aside, never replayed')
  const ts = '2026-12-23T12:00:00.000Z'
  const goodPost = { $type: ids.AppBskyFeedPost, text: 'fixture', createdAt: ts }
  const fixtureCid = await cidForCbor(encode(goodPost))
  const goodLike = {
    $type: ids.AppBskyFeedLike,
    subject: { uri: 'at://did:example:fixture/app.bsky.feed.post/x', cid: fixtureCid.toString() },
    createdAt: ts,
  }
  const goodRepost = { ...goodLike, $type: ids.AppBskyFeedRepost }
  // A CBOR map header and key with the value missing, from the regression
  // tests of the 3 Nov repair: it reaches the decode error seen in September.
  const broken = Uint8Array.from([0xa1, 0x61, 0x61])
  type OpSpec = { collection: string; action?: string; record?: unknown; bytes?: Uint8Array }
  const commit = async (specs: OpSpec[], opts: { seq?: number; car?: Uint8Array } = {}) => {
    const blocks = new BlockMap()
    const ops: { action: string; path: string; cid: unknown }[] = []
    for (const [i, spec] of specs.entries()) {
      const action = spec.action ?? 'create'
      let cid = null
      if (action !== 'delete') {
        const bytes = spec.bytes ?? encode(spec.record ?? goodPost)
        cid = await cidForCbor(bytes)
        blocks.set(cid, bytes)
      }
      ops.push({ action, path: `${spec.collection}/${i}`, cid })
    }
    return {
      $type: 'com.atproto.sync.subscribeRepos#commit',
      seq: opts.seq ?? 101,
      rebase: false,
      tooBig: false,
      repo: 'did:example:fixture',
      commit: fixtureCid,
      rev: '3lu2puy3iwbuj',
      since: null,
      blocks: opts.car ?? (await blocksToCarFile(null, blocks)),
      ops,
      blobs: [],
      time: ts,
    } as any
  }

  await check('an undecodable post costs only itself, not its siblings', async () => {
    const before = dropStats().total
    const ops = await getOpsByType(
      await commit([
        { collection: ids.AppBskyFeedPost, bytes: broken },
        { collection: ids.AppBskyFeedPost },
        { collection: ids.AppBskyFeedPost, action: 'update' },
        { collection: ids.AppBskyFeedPost, action: 'delete' },
        { collection: ids.AppBskyFeedLike, record: goodLike },
        { collection: ids.AppBskyFeedRepost, record: goodRepost },
      ]),
    )
    assert.deepEqual(
      ops.undecodable.map((u) => u.path),
      [`${ids.AppBskyFeedPost}/0`],
    )
    assert.match(ops.undecodable[0].error, /CBOR decode error/)
    assert.equal(ops.posts.creates.length, 1)
    assert.equal(ops.posts.creates[0].record.text, 'fixture')
    assert.equal(ops.posts.updates.length, 1)
    assert.equal(ops.posts.deletes.length, 1)
    assert.equal(ops.likes.creates.length, 1)
    assert.equal(ops.reposts.creates.length, 1)
    assert.equal(dropStats().total - before, 1)
  })
  await check('a record outside the stored collections is never decoded', async () => {
    const before = dropStats().total
    const ops = await getOpsByType(
      await commit([
        { collection: 'dev.knotless.ref', bytes: broken },
        { collection: ids.AppBskyFeedPost },
      ]),
    )
    assert.equal(ops.undecodable.length, 0)
    assert.equal(ops.posts.creates.length, 1)
    assert.equal(dropStats().total - before, 0)
  })
  await check('a like or repost update is skipped without being decoded', async () => {
    const ops = await getOpsByType(
      await commit([
        { collection: ids.AppBskyFeedLike, action: 'update', bytes: broken },
        { collection: ids.AppBskyFeedRepost, action: 'update', bytes: broken },
      ]),
    )
    assert.equal(ops.undecodable.length, 0)
    assert.equal(ops.likes.creates.length + ops.reposts.creates.length, 0)
  })
  await check('a commit with a broken CAR keeps its deletions', async () => {
    const deletesOnly = await getOpsByType(
      await commit(
        [
          { collection: ids.AppBskyFeedPost, action: 'delete' },
          { collection: ids.AppBskyFeedLike, action: 'delete' },
        ],
        { car: broken },
      ),
    )
    assert.equal(deletesOnly.posts.deletes.length, 1)
    assert.equal(deletesOnly.likes.deletes.length, 1)
    assert.equal(deletesOnly.undecodable.length, 0, 'the CAR is never read')

    const mixed = await getOpsByType(
      await commit(
        [
          { collection: ids.AppBskyFeedPost },
          { collection: ids.AppBskyFeedPost },
          { collection: ids.AppBskyFeedPost, action: 'delete' },
        ],
        { car: broken },
      ),
    )
    assert.equal(mixed.posts.deletes.length, 1)
    assert.equal(mixed.undecodable.length, 2, 'each create fails on its own')
  })

  const dlDir = await mkdtemp(join(tmpdir(), 'deadletter-test-'))
  const dlLines = (service: string) => {
    const name = readdirSync(dlDir).find(
      (n) => n.startsWith(`deadletter-${service}-`) && n.endsWith('.ndjson'),
    )
    if (!name) return []
    return readFileSync(join(dlDir, name), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  }
  await check('keeps the whole event, blocks included, in a form that reads back', async () => {
    const evt = await commit([{ collection: ids.AppBskyFeedPost, bytes: broken }], { seq: 7 })
    const w = await DeadLetterWriter.create(dlDir, 'wss://full', 1024 ** 3)
    assert.equal(
      await w!.write({ stream: 'repo', seq: 7, error: new Error('boom'), event: evt }),
      'kept',
    )
    await w!.close()
    const [line] = dlLines('wss-full')
    assert.equal(line.v, 1)
    assert.equal(line.seq, 7)
    assert.equal(line.error, 'boom')
    assert.equal(line.partial, false)
    assert.equal(line.truncated, false)
    const back = jsonToLex(line.event) as any
    assert.deepEqual(Buffer.from(back.blocks), Buffer.from(evt.blocks))
    assert.equal(String(back.ops[0].cid), String(evt.ops[0].cid))
    assert.equal(back.repo, evt.repo)
    assert.equal(back.time, evt.time)
  })
  await check('past the daily budget, keeps the ops but not the blocks', async () => {
    const evt = await commit([{ collection: ids.AppBskyFeedPost }], { seq: 8 })
    const w = await DeadLetterWriter.create(dlDir, 'wss://small', 10)
    assert.equal(
      await w!.write({ stream: 'repo', seq: 8, error: new Error('boom'), event: evt }),
      'truncated',
    )
    await w!.close()
    const [line] = dlLines('wss-small')
    assert.equal(line.truncated, true)
    assert.equal(line.event.blocks, null)
    assert.equal(line.event.ops[0].path, `${ids.AppBskyFeedPost}/0`)
    assert.equal(typeof line.event.ops[0].cid.$link, 'string')
  })
  await check('the budget counts what an earlier run already wrote today', async () => {
    const evt = await commit([{ collection: ids.AppBskyFeedPost }], { seq: 9 })
    const first = await DeadLetterWriter.create(dlDir, 'wss://restart', 1024 ** 3)
    assert.equal(await first!.write({ stream: 'repo', seq: 9, error: 'x', event: evt }), 'kept')
    await first!.close()
    const size = Buffer.byteLength(readFileSync(join(dlDir, readdirSync(dlDir).find((n) => n.includes('wss-restart'))!)))
    const second = await DeadLetterWriter.create(dlDir, 'wss://restart', size + 100)
    assert.equal(await second!.write({ stream: 'repo', seq: 9, error: 'x', event: evt }), 'truncated')
    await second!.close()
  })
  await check('an unusable directory gives no writer instead of throwing', async () => {
    const blocker = join(dlDir, 'not-a-dir')
    writeFileSync(blocker, 'x')
    assert.equal(await DeadLetterWriter.create(join(blocker, 'sub'), 'wss://x', 1), null)
  })

  // Never connected and never flushed: the database is a stub, and every check
  // ends with writer.reset() so no flush timer fires against it.
  const fakeDb = {} as any
  class ThrowingStream extends StreamSubscriptionBase<any, { rows: number[] }> {
    constructor() {
      super(fakeDb, 'wss://throwing', {
        name: 'throwing',
        method: ids.ComAtprotoSyncSubscribeRepos,
        spec: {
          empty: () => ({ rows: [] }),
          size: (b) => b.rows.length,
          write: async () => {},
          tables: (b) => ({ t: b.rows }),
        },
      })
    }
    protected eventTime() {
      return null
    }
    protected async prepare(): Promise<null> {
      throw new Error('prepare blew up')
    }
  }
  await check('an exception in prepare() moves the cursor on instead of resubscribing', async () => {
    const s = new ThrowingStream() as any
    s.deadLetters = await DeadLetterWriter.create(dlDir, 'wss://throwing', 1024 ** 3)
    await s.handle({ seq: 555, time: ts })
    await s.handle({ seq: 556, time: ts })
    assert.equal(s.writer.pendingSeq, 556, 'both seqs reach the writer, so the cursor passes them')
    assert.equal(s.stats().deadLettered, 2)
    assert.equal(s.stats().deadLetterLost, 0)
    s.writer.reset()
    await s.deadLetters.close()
    assert.deepEqual(dlLines('wss-throwing').map((l) => l.seq), [555, 556])
  })
  await check('without a dead-letter file the event is still skipped, and counted as lost', async () => {
    const s = new ThrowingStream() as any
    await s.handle({ seq: 557, time: ts })
    assert.equal(s.writer.pendingSeq, 557)
    assert.equal(s.stats().deadLetterLost, 1)
    s.writer.reset()
  })
  await check('a commit with one undecodable post stores the rest and keeps a copy', async () => {
    const s = new FirehoseSubscription(fakeDb, 'wss://firehose', { dataDir: null }) as any
    s.deadLetters = await DeadLetterWriter.create(dlDir, 'wss://firehose', 1024 ** 3)
    await s.handle(
      await commit(
        [
          { collection: ids.AppBskyFeedPost, bytes: broken },
          { collection: ids.AppBskyFeedPost },
          { collection: ids.AppBskyFeedPost, action: 'delete' },
        ],
        { seq: 600 },
      ),
    )
    assert.equal(s.writer.pendingSeq, 600)
    assert.equal(s.writer.buf.posts.length, 1)
    assert.equal(s.writer.buf.postDeletions.length, 1)
    assert.equal(s.stats().deadLettered, 1)
    s.writer.reset()
    await s.deadLetters.close()
    const [line] = dlLines('wss-firehose')
    assert.equal(line.partial, true)
    assert.deepEqual(line.failedOps.map((op: any) => op.path), [`${ids.AppBskyFeedPost}/0`])
  })
  await rm(dlDir, { recursive: true, force: true })

  console.log('Post edits -- every version keeps its whole record')
  const versions = async (...specs: OpSpec[][]) => {
    const s = new FirehoseSubscription(fakeDb, 'wss://edits', { dataDir: null }) as any
    const rows: any[] = []
    for (const [i, spec] of specs.entries()) {
      const buf = { posts: [], media: [], postDeletions: [], engagements: [], engagementDeletions: [], accountEvents: [] } as any
      const fill = await s.prepare(await commit(spec, { seq: 700 + i }))
      fill?.(buf)
      rows.push(...buf.posts)
    }
    return rows
  }
  await check('an edit that changes only languages and self-labels is visible in the record', async () => {
    const original = { ...goodPost, langs: ['en'] }
    const edited = {
      ...goodPost,
      langs: ['de'],
      labels: { $type: 'com.atproto.label.defs#selfLabels', values: [{ val: 'graphic-media' }] },
    }
    const [a, b] = await versions(
      [{ collection: ids.AppBskyFeedPost, record: original }],
      [{ collection: ids.AppBskyFeedPost, action: 'update', record: edited }],
    )
    assert.equal(a.isEdit, false)
    assert.equal(b.isEdit, true)
    assert.equal(a.text, b.text, 'the extracted columns cannot tell the versions apart')
    assert.deepEqual(JSON.parse(a.record).langs, ['en'])
    assert.deepEqual(JSON.parse(b.record).langs, ['de'])
    assert.equal(JSON.parse(a.record).labels, undefined)
    assert.equal(JSON.parse(b.record).labels.values[0].val, 'graphic-media')
  })
  await check('blob refs are kept in the atproto JSON form and read back', async () => {
    const withImage = {
      ...goodPost,
      embed: {
        $type: 'app.bsky.embed.images',
        images: [{
          alt: 'alt',
          image: { $type: 'blob', ref: fixtureCid, mimeType: 'image/jpeg', size: 1234 },
          aspectRatio: { width: 4, height: 3 },
        }],
      },
    }
    const [row] = await versions([{ collection: ids.AppBskyFeedPost, record: withImage }])
    const json = JSON.parse(row.record)
    assert.equal(json.embed.images[0].image.ref.$link, fixtureCid.toString())
    const back = jsonToLex(json) as any
    assert.equal(String(back.embed.images[0].image.ref), fixtureCid.toString())
  })
  await check('NULs and lone surrogates, which Postgres refuses in jsonb, are cleaned out', async () => {
    // NULs where the lexicon lets them through: in the text, and in a field
    // a third-party client added. A lone surrogate cannot survive CBOR's UTF-8
    // (the encoder already replaces it), so it arrives as U+FFFD either way.
    const nasty = {
      ...goodPost,
      text: 'a\u0000b',
      ['x\u0000y']: 'c\u0000d lone \ud800 surrogate',
    }
    const [row] = await versions([{ collection: ids.AppBskyFeedPost, record: nasty }])
    assert.ok(!row.record.includes('\\u0000'), row.record)
    assert.ok(!row.record.includes('\\ud800'), row.record)
    const json = JSON.parse(row.record)
    assert.equal(json.text, 'ab')
    assert.equal(json.xy, 'cd lone \ufffd surrogate')
  })

  console.log('R1.4a -- a value that does not fit its column costs that field, not the batch')
  const mediaRows = async (embed: unknown) => {
    const s = new FirehoseSubscription(fakeDb, 'wss://clamp', { dataDir: null }) as any
    const buf = { posts: [], media: [], postDeletions: [], engagements: [], engagementDeletions: [], accountEvents: [] } as any
    const fill = await s.prepare(
      await commit([{ collection: ids.AppBskyFeedPost, record: { ...goodPost, embed } }]),
    )
    fill?.(buf)
    return { posts: buf.posts, media: buf.media }
  }
  const imageBlob = { $type: 'blob', ref: fixtureCid, mimeType: 'image/jpeg', size: 1234 }
  await check('the 2 Dec aspect height is stored as null, the post and the width are kept', async () => {
    const before = recoveryStats().total
    const { posts, media } = await mediaRows({
      $type: 'app.bsky.embed.images',
      images: [
        { alt: 'a', image: imageBlob, aspectRatio: { width: 1080, height: 4_292_542_531 } },
        { alt: 'b', image: imageBlob, aspectRatio: { width: 4, height: 3 } },
      ],
    })
    assert.equal(posts.length, 1, 'the record passed the lexicon')
    assert.equal(media.length, 2)
    assert.equal(media[0].aspectW, 1080)
    assert.equal(media[0].aspectH, null)
    assert.equal(media[1].aspectW, 4)
    assert.equal(media[1].aspectH, 3)
    assert.equal(recoveryStats().total - before, 1)
    assert.equal(
      recoveryStats().byReason[`${ids.AppBskyFeedPost}: aspectRatio/height does not fit an integer column`] > 0,
      true,
    )
    // the full record keeps the original value: jsonb holds it fine
    assert.equal(JSON.parse(posts[0].record).embed.images[0].aspectRatio.height, 4_292_542_531)
  })
  await check('the int4 boundary: 2^31 - 1 is kept, 2^31 is not (video)', async () => {
    const before = recoveryStats().total
    const { media } = await mediaRows({
      $type: 'app.bsky.embed.video',
      video: { $type: 'blob', ref: fixtureCid, mimeType: 'video/mp4', size: 1234 },
      aspectRatio: { width: 2_147_483_647, height: 2_147_483_648 },
    })
    assert.equal(media.length, 1)
    assert.equal(media[0].aspectW, 2_147_483_647)
    assert.equal(media[0].aspectH, null)
    assert.equal(recoveryStats().total - before, 1)
  })
  await check('no aspect ratio is null, and not a recovery', async () => {
    const before = recoveryStats().total
    const { media } = await mediaRows({
      $type: 'app.bsky.embed.images',
      images: [{ alt: '', image: imageBlob }],
    })
    assert.equal(media.length, 1)
    assert.equal(media[0].aspectW, null)
    assert.equal(media[0].aspectH, null)
    assert.equal(recoveryStats().total - before, 0)
  })

  console.log('R1.2 -- a silent connection is replaced inside the process')
  process.env.COLLECTOR_STALL_TIMEOUT_MS = '300'
  const until = async (cond: () => boolean, ms: number) => {
    const t = Date.now()
    while (!cond() && Date.now() - t < ms) await wait(10)
    return Date.now() - t
  }
  // No database: gaps stay in memory and the cursor is always "none yet".
  class LivenessStream extends StreamSubscriptionBase<any, { rows: number[] }> {
    opened = 0
    constructor(
      service: string,
      private source?: (signal: AbortSignal) => AsyncIterable<any>,
    ) {
      super(fakeDb, service, {
        name: 'liveness',
        method: ids.ComAtprotoSyncSubscribeRepos,
        spec: {
          empty: () => ({ rows: [] }),
          size: (b) => b.rows.length,
          write: async () => {},
          tables: (b) => ({ t: b.rows }),
        },
      })
      ;(this as any).gaps = {
        open: [],
        openGap: () => ({}),
        closeGap: () => {},
        reclassify: () => {},
        closeOrphans: async () => {},
        shutdown: async () => {},
      }
    }
    async getCursor() {
      return {}
    }
    protected openStream(signal: AbortSignal) {
      this.opened++
      return this.source ? this.source(signal) : super.openStream(signal)
    }
    protected eventTime() {
      return null
    }
    protected async prepare(): Promise<null> {
      return null
    }
  }
  const stopQuickly = async (s: LivenessStream) => {
    const t = Date.now()
    await s.stop()
    assert.ok(Date.now() - t < 500, `stop() took ${Date.now() - t}ms`)
  }

  await check('a handshake that never completes is torn down and retried (T3)', async () => {
    // accepts TCP and never answers the upgrade: what the 17 Nov repair
    // reproduced on loopback
    let conns = 0
    let closed = 0
    const sockets = new Set<Socket>()
    const server = createServer((sock) => {
      conns++
      sockets.add(sock)
      sock.on('close', () => closed++)
      // read (and ignore) the upgrade request, or the client's FIN goes unseen
      sock.resume()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as AddressInfo).port
    const s = new LivenessStream(`ws://127.0.0.1:${port}`)
    s.run(20).catch(() => {})
    try {
      const took = await until(() => conns >= 2, 3_000)
      assert.ok(conns >= 2, `${conns} connection(s) after ${took}ms`)
      assert.ok(took < 1_500, `second connection after ${took}ms`)
      assert.ok(s.stats().stalls >= 1)
      await until(() => closed >= 1, 1_000)
      assert.ok(closed >= 1, 'the hung socket was closed from our side')
      await stopQuickly(s)
    } finally {
      await s.stop()
      for (const sock of sockets) sock.destroy()
      server.close()
    }
  })
  await check('an open connection that sends nothing is replaced', async () => {
    // the server answers pings, so the client's own heartbeat never fires
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await new Promise<void>((r) => wss.on('listening', () => r()))
    let conns = 0
    wss.on('connection', () => conns++)
    const s = new LivenessStream(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}`)
    s.run(20).catch(() => {})
    try {
      const took = await until(() => conns >= 2, 3_000)
      assert.ok(conns >= 2, `${conns} connection(s) after ${took}ms`)
      assert.ok(s.stats().stalls >= 1)
      await stopQuickly(s)
    } finally {
      await s.stop()
      for (const c of wss.clients) c.terminate()
      wss.close()
    }
  })
  await check('frames that fail validation still count as signs of life', async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await new Promise<void>((r) => wss.on('listening', () => r()))
    let conns = 0
    // A commit with every required field but seq missing. (An unknown type
    // would not do: the message union is open, so it validates.)
    const bogus = new MessageFrame({ seq: 1 }, { type: '#commit' }).toBytes()
    const timers: NodeJS.Timeout[] = []
    wss.on('connection', (ws) => {
      conns++
      timers.push(setInterval(() => ws.send(bogus), 50))
    })
    const s = new LivenessStream(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}`)
    s.run(20).catch(() => {})
    try {
      await wait(1_000)
      assert.equal(s.stats().eventsSeen, 0, 'nothing was valid')
      assert.equal(s.stats().stalls, 0)
      assert.equal(conns, 1)
    } finally {
      await s.stop()
      timers.forEach(clearInterval)
      for (const c of wss.clients) c.terminate()
      wss.close()
    }
  })
  await check('time spent handling an event is not silence (backpressure, database down)', async () => {
    const s = new LivenessStream('wss://backpressure', () => ({
      [Symbol.asyncIterator]: () => {
        let seq = 0
        return {
          next: async () => {
            await wait(5)
            return { value: { seq: ++seq, time: ts }, done: false }
          },
        }
      },
    }))
    // the writer holding the stream for twice the timeout, as it does while it
    // waits for a flush
    let calls = 0
    ;(s as any).writer.add = async () => {
      if (calls++ === 0) await wait(600)
    }
    s.run(20).catch(() => {})
    await wait(1_000)
    assert.ok(calls > 1, 'the stream went on reading afterwards')
    assert.equal(s.stats().stalls, 0)
    assert.equal(s.opened, 1)
    await stopQuickly(s)
  })
  await check('a connection that ignores the abort is abandoned, not waited on', async () => {
    const s = new LivenessStream('wss://wedged', () => ({
      [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => {}) }),
    }))
    s.run(20).catch(() => {})
    const took = await until(() => s.opened >= 2, 2_000)
    assert.ok(s.opened >= 2, `opened ${s.opened} time(s) in ${took}ms`)
    assert.ok(s.stats().stalls >= 1)
    await stopQuickly(s)
  })

  console.log('R1.3 -- the database being down never ends the process')
  await check('a failing step is retried until it succeeds, and the wait is reported', async () => {
    const state = startupState()
    const seen: string[] = []
    let calls = 0
    const result = await retryUntilDone(
      'migrations',
      async () => {
        calls++
        if (calls <= 3) {
          seen.push(`${state.status}/${state.attempts}`)
          throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), {
            code: 'ECONNREFUSED',
          })
        }
        seen.push(`${state.status}/${state.attempts}/${state.lastError}`)
        return 'done'
      },
      { state, signal: new AbortController().signal, baseMs: 5, ceilingMs: 20 },
    )
    assert.equal(result, 'done')
    assert.equal(calls, 4)
    assert.deepEqual(seen, [
      'starting/0',
      'waiting for database/1',
      'waiting for database/2',
      'waiting for database/3/connect ECONNREFUSED 127.0.0.1:5432',
    ])
    assert.equal(state.status, 'starting', 'back to starting once it worked')
    assert.equal(state.step, null)
    assert.equal(state.lastError, null)
  })
  await check('a stop while waiting for the database ends the wait at once', async () => {
    const state = startupState()
    const ac = new AbortController()
    const waiting = retryUntilDone(
      'migrations',
      async () => { throw new Error('the database system is in recovery mode') },
      { state, signal: ac.signal, baseMs: 60_000, ceilingMs: 60_000 },
    )
    await wait(50)
    assert.equal(state.status, 'waiting for database')
    assert.equal(state.step, 'migrations')
    const t = Date.now()
    ac.abort()
    assert.equal(await waiting, undefined)
    assert.ok(Date.now() - t < 50, `took ${Date.now() - t}ms`)
  })
  await check('a refused connection is described by its first error, not an empty one', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED ::1:5432'), { code: 'ECONNREFUSED' })
    assert.equal(describeError(new AggregateError([refused], '')), 'connect ECONNREFUSED ::1:5432')
    assert.equal(
      describeError(Object.assign(new Error('could not extend file'), { code: '53100' })),
      '53100: could not extend file',
    )
  })
  const getHealth = (port: number) =>
    new Promise<{ code: number; body: any }>((resolve, reject) => {
      get({ host: '127.0.0.1', port, path: '/health' }, (res) => {
        let data = ''
        res.on('data', (c) => (data += c))
        res.on('end', () => resolve({ code: res.statusCode ?? 0, body: JSON.parse(data) }))
      }).on('error', reject)
    })
  await check('/health answers before the database does, and says what it is waiting for', async () => {
    const state = startupState()
    const connectedStream = {
      name: 'repo', connected: true, lagMs: 100, lastEventAt: Date.now(),
      lastFlushAt: null, dbUnavailable: false,
    } as any
    const server = startHealthServer({
      port: 0,
      host: '127.0.0.1',
      maxLagMs: 600_000,
      streams: () => [connectedStream],
      startup: () => state,
    })
    try {
      await new Promise((r) => server.once('listening', r))
      const port = (server.address() as AddressInfo).port
      state.status = 'waiting for database'
      state.step = 'database migrations'
      state.attempts = 7
      state.waitingSince = Date.now() - 60_000
      state.lastError = 'ECONNREFUSED: connect ECONNREFUSED 127.0.0.1:5432'
      const waiting = await getHealth(port)
      assert.equal(waiting.code, 503)
      assert.equal(waiting.body.status, 'waiting for database')
      assert.equal(waiting.body.startup.step, 'database migrations')
      assert.equal(waiting.body.startup.attempts, 7)
      assert.match(waiting.body.startup.waitingSince, /^\d{4}-\d\d-\d\dT/)
      // a connected stream does not make a collector that is not running healthy
      assert.equal(waiting.body.healthy, false)
      state.status = 'running'
      const running = await getHealth(port)
      assert.equal(running.code, 200)
      assert.equal(running.body.status, 'ok')
      assert.equal(running.body.startup, undefined)
    } finally {
      server.close()
    }
  })
  await check('init() can be retried until the database answers; the files are set up once', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'r13-'))
    let down = true
    const flakyDb = {
      selectFrom: () => ({
        selectAll: () => ({
          where: () => ({
            executeTakeFirst: async () => {
              if (down) throw new Error('connect ECONNREFUSED 127.0.0.1:5432')
              return { service: 'wss://r13', cursor: '42', lastEventAt: new Date(ts).toISOString() }
            },
          }),
        }),
      }),
    } as any
    const s = new LivenessStream('wss://r13') as any
    s.db = flakyDb
    s.dataDir = dir
    const opened: string[] = []
    s.gaps.openGap = (reason: string) => { opened.push(reason); return {} }
    try {
      await assert.rejects(s.init(), /ECONNREFUSED/)
      const spill = s.writer.spill
      assert.ok(spill, 'the disk fallback was set up on the first attempt')
      assert.deepEqual(opened, [], 'nothing recorded while the state could not be read')
      await assert.rejects(s.init(), /ECONNREFUSED/)
      down = false
      await s.init()
      assert.equal(s.writer.spill, spill, 'not set up a second time')
      assert.deepEqual(opened, ['restart'], 'one restart gap, from the stored watermark')
    } finally {
      await s.stop()
      await rm(dir, { recursive: true, force: true })
    }
  })
  await check('a connection that cannot even be created is retried like a failed one', async () => {
    const s = new LivenessStream('wss://unconstructable', () => {
      throw new Error('bad endpoint')
    })
    s.run(20).catch(() => {})
    const took = await until(() => s.opened >= 3, 2_000)
    assert.ok(s.opened >= 3, `opened ${s.opened} time(s) in ${took}ms`)
    assert.equal(s.stats().loopRestarts, 0, 'an ordinary reconnect, not a restart')
    assert.ok(s.stats().reconnects >= 2)
    await stopQuickly(s)
  })
  await check('a loop that ends other than by stop() is started again', async () => {
    let n = 0
    const s = new LivenessStream('wss://supervised', () => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          // a frame with no seq: nothing for the (absent) database to write
          if (n++ === 0) return { value: {}, done: false }
          throw new Error('relay went away')
        },
      }),
    })) as any
    // the gap after the first disconnect throws: a bug outside the
    // per-connection try, which used to end the loop for good
    let gapCalls = 0
    s.gaps.openGap = () => {
      if (gapCalls++ === 0) throw new Error('bug in gap bookkeeping')
      return {}
    }
    s.run(20).catch(() => {})
    const took = await until(() => s.opened >= 2, 2_000)
    assert.ok(s.opened >= 2, `opened ${s.opened} time(s) in ${took}ms`)
    assert.equal(s.stats().loopRestarts, 1)
    await stopQuickly(s)
    assert.equal(s.stats().loopRestarts, 1, 'stop() is not a restart')
  })
  delete process.env.COLLECTOR_STALL_TIMEOUT_MS

  console.log('R1.5 -- only rows written to Postgres mean the database is back')
  // The disk as it was on 11 Dec 2026: every insert fails with 53100, while the
  // one-row cursor upsert still goes through.
  const disk = { full: true, inserts: 0, cursors: 0 }
  const diskDb = {
    transaction: () => ({
      execute: async (fn: (trx: any) => Promise<void>) => {
        const chain: any = {
          values: () => chain,
          onConflict: () => chain,
          execute: async () => { disk.cursors++ },
        }
        await fn({ insertInto: () => chain })
      },
    }),
  } as any
  const diskSpec = {
    empty: () => ({ rows: [] as number[] }),
    size: (b: { rows: number[] }) => b.rows.length,
    write: async () => {
      disk.inserts++
      if (disk.full) {
        throw Object.assign(new Error('could not extend file: No space left on device'), {
          code: '53100',
        })
      }
    },
    tables: (b: { rows: number[] }) => ({ post: b.rows }),
  }
  const spillDir = await mkdtemp(join(tmpdir(), 'r15-'))
  const diskWriter = async (opts: { shouldSpill?: () => boolean } = {}) => {
    disk.full = true
    disk.inserts = 0
    disk.cursors = 0
    return new BatchWriter(diskDb, 'wss://r15', diskSpec, {
      spill: await SpillWriter.create(spillDir, 'wss://r15'),
      maxAttempts: 1,
      flushIntervalMs: 60_000,
      probeIntervalMs: 150,
      ...opts,
    })
  }
  const batch = async (w: BatchWriter<{ rows: number[] }>, seq: number, rows = 1) => {
    await w.add((b) => { for (let i = 0; i < rows; i++) b.rows.push(seq) }, seq, Date.parse(ts) + seq)
    await w.flush()
  }
  await check('a cursor that can still be written does not make a full disk look recovered', async () => {
    const w = await diskWriter()
    await batch(w, 1)
    assert.equal(w.dbUnavailable, true)
    assert.equal(disk.inserts, 1)
    // the 11 Dec cycle was one of these every 5 s: spill, cursor upsert
    // succeeds, "recovered", next batch back to Postgres, fails, spills
    for (let seq = 2; seq <= 13; seq++) await batch(w, seq)
    assert.equal(w.dbUnavailable, true, 'still unavailable after the cursor writes')
    assert.equal(disk.inserts, 1, 'no batch went back to Postgres before a probe was due')
    assert.equal(w.committedSeq, 13, 'the cursor still follows the spilled rows')
    assert.equal(w.spilledRows, 13)
    assert.equal(w.rowsWritten, 0)
  })
  await check('one batch per probe interval tries Postgres; only rows written clear the flag', async () => {
    const w = await diskWriter()
    await batch(w, 1)
    await wait(200)
    await batch(w, 2)
    assert.equal(disk.inserts, 2, 'the probe tried Postgres')
    assert.equal(w.dbUnavailable, true)
    assert.equal(w.spilledRows, 2, 'the failed probe was spilled like the rest')
    await batch(w, 3)
    assert.equal(disk.inserts, 2, 'the next probe is a whole interval away')
    // a flush with no rows commits the cursor alone, which proves nothing
    const cursors = disk.cursors
    await batch(w, 4, 0)
    assert.equal(disk.cursors, cursors + 1)
    assert.equal(w.dbUnavailable, true, 'a cursor-only flush cleared the flag')
    disk.full = false
    await batch(w, 5)
    assert.equal(disk.inserts, 2, 'not before the probe is due')
    await wait(200)
    await batch(w, 6)
    assert.equal(disk.inserts, 3)
    assert.equal(w.dbUnavailable, false)
    assert.equal(w.rowsWritten, 1)
    await batch(w, 7)
    assert.equal(disk.inserts, 4, 'straight to Postgres again')
    assert.equal(w.spilledRows, 4)
  })
  await check('a due probe tries Postgres even while lag has the stream spilling', async () => {
    const w = await diskWriter({ shouldSpill: () => true })
    w.dbUnavailable = true
    await batch(w, 1)
    assert.equal(disk.inserts, 1)
    disk.full = false
    await wait(200)
    await batch(w, 2)
    assert.equal(w.dbUnavailable, false, 'nothing else would ever clear it')
    await batch(w, 3)
    assert.equal(disk.inserts, 2, 'back on disk, for the lag')
  })
  // the repo stream's wiring: a ladder, which sends batches to disk while it
  // believes the database is down, and learns that from the writer once a tick
  class LadderStream extends StreamSubscriptionBase<any, { rows: number[] }> {
    constructor() {
      super(diskDb, 'wss://r15-ladder', {
        name: 'r15',
        method: ids.ComAtprotoSyncSubscribeRepos,
        spec: diskSpec,
        ladder: {},
        writer: { maxAttempts: 1, flushIntervalMs: 60_000, probeIntervalMs: 150 },
      })
    }
    protected eventTime() {
      return null
    }
    protected async prepare(): Promise<null> {
      return null
    }
  }
  await check('an outage on a full disk is one gap, not one per batch', async () => {
    disk.full = true
    disk.inserts = 0
    const s = new LadderStream() as any
    s.writer.spill = await SpillWriter.create(spillDir, 'wss://r15-ladder')
    const events: string[] = []
    s.gaps = {
      openGap: (reason: string) => { events.push(`open ${reason}`); return {} },
      closeGap: () => { events.push('close') },
    }
    // what the 5 s ladder timer in run() does
    const tick = () => {
      s.ladder.update(0, s.writer.dbUnavailable)
      s.trackDbAvailability()
    }
    for (let seq = 1; seq <= 12; seq++) {
      await batch(s.writer, seq)
      tick()
    }
    assert.deepEqual(events, ['open db_unavailable'])
    assert.equal(disk.inserts, 1)
    disk.full = false
    await wait(200)
    await batch(s.writer, 13)
    assert.equal(s.writer.dbUnavailable, false)
    // before the ladder's next tick, which still has the database down
    await batch(s.writer, 14)
    assert.equal(disk.inserts, 3, 'went to disk until the ladder caught up')
    tick()
    assert.deepEqual(events, ['open db_unavailable', 'close'])
  })

  console.log('R2.2a -- the spill file stops at a disk floor')
  const space = { free: 0, measured: 0, fail: false }
  const floorSpill = (service: string) =>
    SpillWriter.create(spillDir, service, {
      floorBytes: 1_000,
      freeBytes: async () => {
        space.measured++
        if (space.fail) throw new Error('statfs failed')
        return space.free
      },
    })
  const spillLines = (service: string) => {
    const slug = service.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '')
    return readdirSync(spillDir)
      .filter((name) => name.startsWith(`spill-${slug}-`))
      .reduce((n, name) => n + readFileSync(join(spillDir, name), 'utf8').split('\n').length - 1, 0)
  }
  // console.error, counted rather than printed, for the lines that should
  // appear once per crossing of the floor and not once per batch
  const countingErrors = async (fn: () => Promise<void>): Promise<string[]> => {
    const lines: string[] = []
    const original = console.error
    console.error = (...args: unknown[]) => { lines.push(String(args[0])) }
    try {
      await fn()
    } finally {
      console.error = original
    }
    return lines
  }
  await check('defaults to 100 GiB, and COLLECTOR_SPILL_FLOOR_GB=0 turns it off', () => {
    delete process.env.COLLECTOR_SPILL_FLOOR_GB
    assert.equal(spillFloorBytes(), 100 * 1024 ** 3)
    process.env.COLLECTOR_SPILL_FLOOR_GB = '0'
    assert.equal(spillFloorBytes(), 0)
    process.env.COLLECTOR_SPILL_FLOOR_GB = '250'
    assert.equal(spillFloorBytes(), 250 * 1024 ** 3)
    delete process.env.COLLECTOR_SPILL_FLOOR_GB
  })
  await check('measures before every write; refuses below the floor, writes above it', async () => {
    const w = (await floorSpill('wss://r22a-floor'))!
    const one = { seq: 1, tables: { post: [{ uri: 'at://a' }] } }
    space.free = 999
    space.measured = 0
    const errors = await countingErrors(async () => {
      assert.equal(await w.write(one), false)
      assert.equal(await w.write(one), false)
      assert.equal(await w.write(one), false)
    })
    assert.equal(space.measured, 3)
    assert.equal(spillLines('wss://r22a-floor'), 0, 'nothing reached the file')
    assert.equal(w.belowFloor, true)
    assert.equal(w.refusedBatches, 3)
    assert.equal(w.freeBytes, 999)
    assert.equal(errors.filter((l) => l.includes('below the spill floor')).length, 1, errors.join('\n'))
    space.free = 1_000
    assert.equal(await w.write(one), true)
    assert.equal(w.belowFloor, false)
    assert.equal(spillLines('wss://r22a-floor'), 1)
    await w.close()
  })
  await check('free space that cannot be measured does not take the fallback away', async () => {
    const w = (await floorSpill('wss://r22a-statfs'))!
    space.fail = true
    try {
      await countingErrors(async () => {
        assert.equal(await w.write({ seq: 1, tables: { post: [{ uri: 'at://a' }] } }), true)
      })
    } finally {
      space.fail = false
    }
    assert.equal(spillLines('wss://r22a-statfs'), 1)
    await w.close()
  })
  await check('the real statfs: a floor larger than the disk refuses, no floor writes', async () => {
    const huge = (await SpillWriter.create(spillDir, 'wss://r22a-real', { floorBytes: 2 ** 60 }))!
    await countingErrors(async () => {
      assert.equal(await huge.write({ seq: 1, tables: { post: [{ uri: 'at://a' }] } }), false)
    })
    assert.ok((huge.freeBytes ?? 0) > 0, `measured ${huge.freeBytes}`)
    assert.equal(huge.belowFloor, true)
    await huge.close()
    const none = (await SpillWriter.create(spillDir, 'wss://r22a-none'))!
    assert.equal(await none.write({ seq: 1, tables: { post: [{ uri: 'at://a' }] } }), true)
    assert.equal(none.freeBytes, null, 'no floor, so nothing to measure')
    await none.close()
  })
  const floorWriter = async (service: string, opts: { shouldSpill?: () => boolean } = {}) =>
    new BatchWriter(diskDb, service, diskSpec, {
      spill: await floorSpill(service),
      maxAttempts: 1,
      flushIntervalMs: 60_000,
      probeIntervalMs: 60_000,
      ...opts,
    })
  await check('database down and disk at the floor: nothing spilled, cursor held, stream rewinds', async () => {
    disk.full = true
    disk.cursors = 0
    space.free = 10
    const w = await floorWriter('wss://r22a-down')
    await countingErrors(async () => {
      await batch(w, 1)
    })
    assert.equal(w.needsReset, true, 'the stream must replay this range from the relay')
    assert.equal(w.dbUnavailable, true)
    assert.equal(w.spilledRows, 0)
    assert.equal(w.committedSeq, null, 'the cursor did not move past rows stored nowhere')
    assert.equal(disk.cursors, 0)
    assert.equal(w.spill!.belowFloor, true)
    assert.equal(spillLines('wss://r22a-down'), 0)
    // the loop resets the writer and reconnects; more space has been found
    w.reset()
    space.free = 5_000
    await batch(w, 1)
    assert.equal(w.needsReset, false)
    assert.equal(w.spilledRows, 1, 'spilling resumes above the floor')
    assert.equal(w.committedSeq, 1)
    assert.equal(w.spill!.belowFloor, false)
  })
  await check('disk at the floor while lag wants to spill: the rows go to Postgres', async () => {
    disk.full = false
    disk.inserts = 0
    space.free = 10
    const w = await floorWriter('wss://r22a-lag', { shouldSpill: () => true })
    await countingErrors(async () => {
      await batch(w, 1)
    })
    assert.equal(disk.inserts, 1)
    assert.equal(w.rowsWritten, 1)
    assert.equal(w.dbUnavailable, false)
    assert.equal(w.needsReset, false)
    assert.equal(w.committedSeq, 1)
    assert.equal(spillLines('wss://r22a-lag'), 0)
  })
  await rm(spillDir, { recursive: true, force: true })

  console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`)
  process.exit(failures === 0 ? 0 : 1)
}

run()
