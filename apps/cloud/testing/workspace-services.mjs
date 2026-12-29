import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const filename = '测试目录/asset 01.bin'

// No ambient credentials and no implicit target. The caller supplies two
// independently authenticated clients and the approved test owner's ID.
export async function verifyWorkspace(owner, peer, expectedOwner, label, size = 1024 * 1024 + 17) {
  assert.match(label, /^QA-[a-z0-9-]{1,48}$/)
  assert.ok(typeof expectedOwner === 'string' && expectedOwner.length > 0, 'Missing storage owner')
  assert.equal((await owner.me()).id === expectedOwner, true, 'Unexpected storage owner')
  const other = (await peer.me()).id
  assert.ok(other && other !== expectedOwner, 'Missing independent peer')
  const initial = await owner.getSandboxUsage()
  const files = [{ name: '文档/.notes.txt', content: label + ' ' + randomUUID() }]
  const bytes = randomBytes(size)
  const digest = sha256(bytes)
  const created = await owner.createSandboxWorkspace(label, files)
  assert.equal(created.revision, 1)
  const id = created.workspaceId
  assert.ok(
    (await owner.listSandboxWorkspaces()).some((w) => w.workspaceId === id && w.name === label),
  )
  const peerStatus = await peer.getSandboxWorkspace(id).then(
    () => 200,
    (e) => e.status,
  )
  assert.ok([403, 404].includes(peerStatus))
  assert.equal(
    (
      await owner.uploadSandboxFile(
        id,
        1,
        filename,
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
      )
    ).revision,
    2,
  )
  const after = await owner.getSandboxWorkspace(id)
  assert.equal(after.revision, 2)
  assert.deepEqual(after.files, files)
  assert.deepEqual(after.objects, [{ name: filename, bytes: size, binary: true, sha256: digest }])
  await assert.rejects(owner.replaceSandboxWorkspace(id, 1, []), { status: 409, code: 'conflict' })
  assert.equal((await owner.deleteSandboxFile(id, 2, filename)).revision, 3)
  await assert.rejects(owner.downloadSandboxFile(id, 3, filename), { status: 404 })
  const restore = await owner.restoreSandboxWorkspace(id, 3, 2)
  assert.equal(restore.revision, 4)
  assert.deepEqual(
    (await owner.listSandboxHistory(id)).items.map((w) => w.revision),
    [4, 3, 2, 1],
  )
  assert.deepEqual(
    (await owner.listSandboxHistory(id, 3)).items.map((w) => w.revision),
    [2, 1],
  )
  for (const revision of [2, 4]) {
    const response = await owner.downloadSandboxFile(id, revision, filename)
    assert.equal(response.headers.get('x-content-sha256'), digest)
    assert.equal(sha256(Buffer.from(await response.arrayBuffer())), digest)
  }
  const final = await owner.getSandboxUsage()
  assert.equal(final.versions - initial.versions, 4)
  assert.equal(final.objects - initial.objects, 2)
  assert.equal(final.bytes - initial.bytes, size + Buffer.byteLength(files[0].content))
  return {
    workspaceId: id,
    revision: 4,
    size,
    peerStatus,
    versions: 4,
    objects: 2,
    bytes: final.bytes - initial.bytes,
  }
}

// This probe runs disposable jobs only on a local test deployment. A deployed
// account that can write snapshots does not need permission to submit a job.
export async function verifyLocalExecution(owner, workspace) {
  const host = new URL(owner.origin).hostname
  assert.ok(['127.0.0.1', 'localhost', 'api.ninoid.test'].includes(host))
  const { workspaceId, size } = workspace
  let revision = workspace.revision
  const elapsed = {}
  for (const task of ['node', 'python']) {
    const input =
      task === 'node'
        ? "import fs from 'node:fs'; fs.writeFileSync('size.txt',String(fs.statSync('" +
          filename +
          "').size));console.log('node-ok')"
        : "from pathlib import Path\nPath('result.txt').write_text(Path('size.txt').read_text()+' bytes')\nprint('python-ok')"
    const file = task === 'node' ? 'size.txt' : 'result.txt'
    const payload = {
      task,
      input,
      workspace: { workspaceId, revision, writeBack: true },
      outputs: [file],
      timeoutSeconds: 30,
    }
    const key = randomUUID()
    const start = Date.now()
    const { id } = await owner.submitSandboxJob(payload, key)
    assert.equal((await owner.submitSandboxJob(payload, key)).id, id)
    await assert.rejects(owner.submitSandboxJob({ ...payload, input: input + '\n' }, key), {
      status: 409,
      code: 'key_conflict',
    })
    let job
    do {
      await delay(250)
      job = await owner.getSandboxJob(id)
    } while (['queued', 'running'].includes(job.status) && Date.now() - start < 60000)
    elapsed[task] = Date.now() - start
    assert.equal(job.status, 'succeeded')
    assert.equal(job.writeStatus, 'saved')
    assert.equal((await owner.getSandboxJobLogs(id)).stdout.trim(), task + '-ok')
    const expected = String(size) + (task === 'node' ? '' : ' bytes')
    assert.deepEqual((await owner.getSandboxJobArtifact(id)).files, [
      { name: file, content: expected },
    ])
    const snapshot = await owner.getSandboxWorkspace(workspaceId)
    assert.equal(snapshot.revision, ++revision)
    assert.equal(snapshot.files.find((f) => f.name === file).content, expected)
    assert.equal(snapshot.objects[0].bytes, size)
  }
  return { elapsed, revision }
}
