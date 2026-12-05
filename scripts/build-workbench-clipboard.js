import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

if (process.platform === 'darwin') {
  const root = path.resolve(import.meta.dirname, '..')
  const source = path.join(root, 'desktop/electron/resources/extra/common/clipboard/clipboard-watch.swift')
  const directory = path.join(root, `desktop/electron/resources/extra/mac-${process.arch}/clipboard`)
  fs.mkdirSync(directory, { recursive: true })
  const output = path.join(directory, 'clipboard-watch')
  execFileSync('xcrun', ['swiftc', '-O', source, '-o', output], { stdio: 'inherit' })
  fs.chmodSync(output, 0o755)
}
