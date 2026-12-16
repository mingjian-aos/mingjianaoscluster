/**
 * 定制品脚本（筋骨添加，非上游文件）：补写客户端构建记录。
 *
 * 上游 build.ts 只在**整条构建链全部成功**后才 writeClientBuildRecord，
 * 我们跳过了 desktop-bundle，因此需要单独补写，且环境推导必须与 build.ts 完全一致
 * （repositoryClientBuildEnvironment → resolveClientBuildEnvironment）。
 * 写完立刻用 readClientBuildRecord 回读校验，确认产物摘要吻合。
 *
 * 用法：node --import tsx/esm scripts/_write-client-record.ts
 */
import { resolve } from 'node:path'
import {
  readClientBuildRecord,
  repositoryClientBuildEnvironment,
  resolveClientBuildEnvironment,
  writeClientBuildRecord,
} from './client-build-environment.ts'

const root = resolve(import.meta.dirname, '..')
const repositoryEnvironment = repositoryClientBuildEnvironment(root, process.env)
const clientEnvironment = resolveClientBuildEnvironment(
  repositoryEnvironment,
  process.env['DSH_BUILD_CLIENT_PROFILE'],
)

const written = writeClientBuildRecord(root, clientEnvironment)
console.log(`written: ${String(written.artifacts.fileCount)} artifact(s), sha256=${written.artifacts.sha256.slice(0, 16)}…`)

// 回读校验：readClientBuildRecord 会在产物与记录不一致时抛错
const verified = readClientBuildRecord(root)
console.log(`verified: readClientBuildRecord ok, ${String(verified.artifacts.fileCount)} artifact(s)`)
console.log(`environment keys: ${Object.keys(verified.environment).length}`)
