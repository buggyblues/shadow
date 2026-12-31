import { spawnSync } from 'node:child_process'
import { dirname } from 'node:path'
import {
  mkdirSync,
  lstatSync,
  writeSync,
  constants,
  openSync,
  readSync,
  fstatSync,
  closeSync,
  writeFileSync,
} from 'node:fs'

// A bounded JSON header, raw file bytes, then a commit marker. Only run
// after the worker has verified every object and closed the input stream.
let pending = Buffer.alloc(0)
const stream = process.stdin[Symbol.asyncIterator]()
async function receive() {
  const part = await stream.next()
  if (part.done) throw Error('Incomplete input')
  pending = Buffer.concat([pending, part.value])
}
while (!pending.includes(10)) {
  if (pending.length > 3145728) throw Error('Header limit')
  await receive()
}
const split = pending.indexOf(10)
const { task, input, entries = [] } = JSON.parse(pending.subarray(0, split).toString())
pending = pending.subarray(split + 1)
for (const { name, bytes } of entries) {
  const path = filename(name)
  mkdirSync(dirname(path), { recursive: true })
  const fd = openSync(path, 'wx')
  try {
    let left = bytes
    while (left > 0) {
      if (!pending.length) await receive()
      const written = writeSync(fd, pending, 0, Math.min(left, pending.length))
      pending = pending.subarray(written)
      left -= written
    }
  } finally {
    closeSync(fd)
  }
}
while (pending.length < 3) await receive()
if (pending.toString() !== 'END' || !(await stream.next()).done) throw Error('Invalid transfer')
if (typeof input !== 'string') process.exit(2)
if (task === 'text-stats') {
  console.log(
    JSON.stringify({
      bytes: Buffer.byteLength(input),
      words: input.match(/\S+/gu)?.length ?? 0,
      lines: input.length ? input.split(/\r\n|\r|\n/).length : 0,
    }),
  )
} else if (task === 'node' || task === 'python') {
  console.log(JSON.stringify(run(task, JSON.parse(input))))
} else process.exit(2)

function filename(name) {
  if (
    typeof name !== 'string' ||
    !name
      .split('/')
      .every((p) => /^(?!.*[. ]$)[\p{L}\p{N}_.@][\p{L}\p{N}\p{M}_. @()+,-]*$/u.test(p))
  )
    throw Error('Invalid filename')
  return './' + name
}

function output(name, remaining) {
  let parent = dirname(filename(name))
  while (parent !== '.') {
    if (!lstatSync(parent).isDirectory()) throw Error('Invalid directory')
    parent = dirname(parent)
  }
  const fd = openSync(
    filename(name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    if (!fstatSync(fd).isFile()) throw Error('Expected regular file')
    const buf = Buffer.alloc(remaining + 1)
    const n = readSync(fd, buf, 0, buf.length, 0)
    if (n > remaining) throw Error('Output limit')
    return buf.subarray(0, n)
  } finally {
    closeSync(fd)
  }
}

function run(task, { source, files, outputs }) {
  for (const file of files) {
    const path = filename(file.name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, file.content, { flag: 'wx' })
  }
  const python = task === 'python'
  // Keep the control program out of user files, including hidden entries.
  const proc = spawnSync(
    python ? '/usr/bin/python3' : process.execPath,
    python ? ['-I', '-B', '-'] : ['--input-type=module', '-'],
    {
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/workspace', LANG: 'C.UTF-8' },
      maxBuffer: 8192,
      killSignal: 'SIGKILL',
      input: source,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  )
  const clean = (b) => b?.subarray(0, 8192).toString('utf8').replaceAll('\0', '�') ?? ''
  const logs = {
    stdout: clean(proc.stdout),
    stderr: clean(proc.stderr),
    exitCode: proc.status,
    error: null,
  }
  if (proc.error || proc.status !== 0)
    return {
      ...logs,
      error: proc.error?.code === 'ENOBUFS' ? 'log_limit' : 'process_failed',
      files: [],
    }
  try {
    let remaining = 4 * 1024 * 1024
    let textRemaining = 32768
    const results = outputs.map((name) => {
      const data = output(name, remaining)
      remaining -= data.length
      if (data.length <= textRemaining && !data.includes(0)) {
        const content = data.toString('utf8')
        if (Buffer.from(content).equals(data)) {
          textRemaining -= data.length
          return { name, content }
        }
      }
      return { name, encoding: 'base64', content: data.toString('base64') }
    })
    return { ...logs, files: results }
  } catch {
    return { ...logs, error: 'invalid_output', files: [] }
  }
}
