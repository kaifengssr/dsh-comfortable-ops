/**
 * Host half of 更舒服的操作.
 *
 * A small local RPC service backs the settings page, session actions, update
 * prompt state and tool-call bubble. The rest of the file is the DSH Host
 * integration: persistent file colors, guarded deletion, the plan-mode
 * automation and the desktop restart helper.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { Readable } from 'node:stream'

async function loadDefineTool() {
  try {
    const shared = await import('@deepseek-ai/dsh-tools')
    if (typeof shared.defineTool === 'function') return shared.defineTool
  } catch {}
  const candidates = []
  if (process.env.DSH_HOME && process.env.DSH_PROFILE) {
    candidates.push(join(process.env.DSH_HOME, 'profiles', process.env.DSH_PROFILE, 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js'))
  }
  if (process.env.DSH_INSTALL_DIR) {
    candidates.push(join(process.env.DSH_INSTALL_DIR, '..', '..', '..', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js'))
    candidates.push(join(process.env.DSH_INSTALL_DIR, '..', '..', '..', '..', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js'))
    candidates.push(join(process.env.DSH_INSTALL_DIR, 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js'))
  }
  candidates.push(join(homedir(), '.dsh', 'profiles', process.env.DSH_PROFILE || 'desktop', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js'))
  candidates.push(join(process.cwd(), 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js'))
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    try {
      const shared = await import(pathToFileURL(candidate).href)
      if (typeof shared.defineTool === 'function') return shared.defineTool
    } catch {}
  }
  throw new Error('comfortable-ops: cannot resolve @deepseek-ai/dsh-tools')
}

const defineTool = await loadDefineTool()

const PLUGIN = 'comfortable-ops'
const MODE_LABELS = { 1: '一档（关闭）', 2: '二档A（思考链自检）', 3: '二档B（Agent 自证）', 4: '三档（用户确认）' }
const DEFAULT_STATE = {
  version: 1,
  settings: { planAuto: false, deleteMode: 1 },
  fileColors: {},
  hiddenSessions: {},
  ignoredUpdateVersions: [],
}

const DELETE_WORD = /(?:remove-item|(?:^|[;&|]\s*|\/c\s+)(?:rm|del|erase|rmdir|rd|unlink)\b|fs\.(?:rm|rmSync|unlink|rmdir)|os\.(?:remove|unlink|rmdir)|shutil\.rmtree|rimraf|git\s+(?:clean|rm)|drop\s+table|format-volume)/i
const SHELL_TOOL = /(?:^|[_.:-])(?:pwsh|powershell|bash|sh|shell|terminal|cmd|exec)(?:$|[_.:-])/i
const FILE_DELETE_TOOL = /(?:(?:delete|remove|unlink|rmdir|purge|erase).*(?:file|files|path|paths|dir|directory|folder|folders|workspace|asset|assets|fs))|(?:(?:file|files|path|paths|dir|directory|folder|folders|workspace|asset|assets|fs).*(?:delete|remove|unlink|rmdir|purge|erase))/i

export const name = PLUGIN
export const inject = ['tools', 'systemPrompt', 'connection', 'webServer']

function defaultPlanMode() {
  return { active: false, pending: false }
}

export function apply(ctx) {
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const dataDir = join(dshHome, 'comfortable-ops')
  const stateFile = join(dataDir, 'state.json')
  const sessionsRoot = join(dshHome, 'sessions')
  const cacheRoot = join(dshHome, 'storages', 'session_projcache', 'sessions')
  mkdirSync(dataDir, { recursive: true })

  let state = loadState()
  let clientAliveAt = 0
  let planModeInjected = false
  const deleteToolDisposers = []
  const activeCalls = new Map()
  const cancelledCalls = new Set()

  function loadState() {
    try {
      if (!existsSync(stateFile)) return structuredClone(DEFAULT_STATE)
      const parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
      return {
        ...structuredClone(DEFAULT_STATE),
        ...parsed,
        settings: { ...DEFAULT_STATE.settings, ...(parsed.settings || {}) },
        fileColors: parsed.fileColors || {},
        hiddenSessions: parsed.hiddenSessions || {},
        ignoredUpdateVersions: Array.isArray(parsed.ignoredUpdateVersions) ? parsed.ignoredUpdateVersions : [],
      }
    } catch (error) {
      console.warn(`[${PLUGIN}] state read failed`, error)
      return structuredClone(DEFAULT_STATE)
    }
  }

  function saveState() {
    try {
      const temporary = `${stateFile}.tmp`
      writeFileSync(temporary, JSON.stringify(state, null, 2), 'utf8')
      renameSync(temporary, stateFile)
    } catch (error) {
      console.warn(`[${PLUGIN}] state write failed`, error)
      // Roll the in-memory copy back to the last durable state so tools, guard
      // and the visible settings never disagree after a failed save.
      try { state = loadState() } catch {}
      throw new Error(`保存插件状态失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  function normalizeKey(filePath) {
    const normalized = resolve(filePath)
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized
  }

  function resolveToolPath(agent, raw) {
    const cwd = ctx.get('workingDirectory')?.get?.(agent.session) ?? process.cwd()
    return resolve(cwd, String(raw))
  }

  function fileStat(filePath) {
    try {
      const info = lstatSync(filePath)
      return { mtimeMs: info.mtimeMs, size: info.size, isDirectory: info.isDirectory() }
    } catch {
      return undefined
    }
  }

  function colorRecord(filePath) {
    return state.fileColors[normalizeKey(filePath)]
  }

  function setColor(filePath, color, meta = {}) {
    const info = fileStat(filePath)
    if (!info) return undefined
    const record = { color, path: resolve(filePath), mtimeMs: info.mtimeMs, size: info.size, updatedAt: Date.now() }
    if (color === 'green') {
      record.grantedBy = meta.grantedBy || 'agent'
      record.grantedUnderMode = Number(meta.grantedUnderMode) || (Number(state.settings.deleteMode) || 1)
    }
    state.fileColors[normalizeKey(filePath)] = record
    saveState()
    return record
  }

  function effectiveColor(filePath) {
    const record = colorRecord(filePath)
    const info = fileStat(filePath)
    const mode = Number(state.settings.deleteMode) || 1
    if (!info) return { color: 'red', record }
    if (!record) return { color: 'red', record: { color: 'red', path: resolve(filePath), ...info, updatedAt: 0 } }
    if (record.color === 'green' && mode >= 4 && record.grantedBy !== 'user') {
      // An Agent self-certified green cannot skip the user-confirmed tier.
      const downgraded = { ...record, color: 'yellow', mtimeMs: info.mtimeMs, size: info.size, updatedAt: Date.now() }
      delete downgraded.grantedBy
      delete downgraded.grantedUnderMode
      state.fileColors[normalizeKey(filePath)] = downgraded
      saveState()
      return { color: 'yellow', record: downgraded }
    }
    if (record.color === 'green' && (record.mtimeMs !== info.mtimeMs || record.size !== info.size)) {
      // A file approved for deletion was changed afterwards. Never keep it green.
      const downgraded = { ...record, color: 'yellow', mtimeMs: info.mtimeMs, size: info.size, updatedAt: Date.now() }
      delete downgraded.grantedBy
      delete downgraded.grantedUnderMode
      state.fileColors[normalizeKey(filePath)] = downgraded
      saveState()
      return { color: 'yellow', record: downgraded }
    }
    return { color: record.color, record }
  }

  function directoryUntrustedChildren(rootPath) {
    const untrusted = []
    const stack = [rootPath]
    let inspected = 0
    while (stack.length > 0) {
      const directory = stack.pop()
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (++inspected > 20000) throw new Error('目录太大，无法在删除前逐个检查子项；请先缩小范围。')
        const child = join(directory, entry.name)
        const color = effectiveColor(child).color
        if (color !== 'green') untrusted.push({ path: child, color })
        if (entry.isDirectory()) stack.push(child)
      }
    }
    return untrusted
  }

  function removeColorEntriesUnder(rootPath) {
    const prefix = `${normalizeKey(rootPath)}${sep}`
    for (const key of Object.keys(state.fileColors)) {
      if (key === normalizeKey(rootPath) || key.startsWith(prefix)) delete state.fileColors[key]
    }
  }

  function downgradeAgentGreensForMode(mode) {
    if (Number(mode) < 4) return
    for (const [key, record] of Object.entries(state.fileColors)) {
      if (record.color === 'green' && record.grantedBy !== 'user') {
        state.fileColors[key] = { ...record, color: 'yellow', updatedAt: Date.now() }
        delete state.fileColors[key].grantedBy
        delete state.fileColors[key].grantedUnderMode
      }
    }
  }

  function isRoot(agent) {
    try {
      const subagents = ctx.get('subagents')
      if (typeof subagents?.rootOf !== 'function') return true
      return subagents.rootOf(agent) === agent
    } catch {
      return true
    }
  }

  function sessionVariants(sessionId) {
    const raw = String(sessionId).replace(/^session-/, '')
    return new Set([String(sessionId), raw, `session-${raw}`])
  }

  function agentTree(sessionId, allAgents) {
    const subagents = ctx.get('subagents')
    const variants = sessionVariants(sessionId)
    return allAgents.filter(agent => {
      if (variants.has(agent.id)) return true
      try {
        const root = subagents?.rootOf?.(agent)
        return root ? variants.has(root.id) : false
      } catch { return false }
    })
  }

  function knownSessionIds(allAgents) {
    const ids = new Set(allAgents.map(agent => agent.id))
    try {
      const registry = ctx.get('workspaceRegistry')
      for (const workspace of registry?.list?.() ?? []) {
        for (const id of workspace?.sessionIds ?? []) ids.add(id)
      }
    } catch {}
    try {
      for (const item of Object.values(state.hiddenSessions ?? {})) {
        if (item?.sessionId) ids.add(item.sessionId)
      }
    } catch {}
    return [...ids]
  }

  function jobActive(job) {
    return job?.status === 'running' || job?.status === 'stopping'
  }

  function scheduleInvolves(sessionId, entry) {
    if (entry?.status !== 'active') return false
    const variants = sessionVariants(sessionId)
    if ((entry.target?.kind === 'session' || entry.target?.kind === 'new_once') && variants.has(entry.target.sessionId)) return true
    return Array.isArray(entry.involvedSessionIds) && entry.involvedSessionIds.some(id => variants.has(id))
  }

  async function sessionBusy(sessionId) {
    const reasons = new Set()
    const agents = ctx.get('agents')
    if (typeof agents?.list !== 'function') {
      return { busy: true, reasons: ['无法读取 Agent 状态，按仍在运行处理'] }
    }
    let allAgents
    try { allAgents = agents.list() } catch { return { busy: true, reasons: ['无法读取 Agent 状态，按仍在运行处理'] } }
    const tree = agentTree(sessionId, allAgents)
    if (tree.some(agent => agent.status === 'running')) reasons.add('当前会话或子 Agent 正在运行')

    const jobs = ctx.get('jobs')
    if (!jobs) {
      reasons.add('无法读取后台任务状态，按仍有任务处理')
    } else {
      try {
        const callers = new Set([...sessionVariants(sessionId), ...tree.map(agent => agent.id)])
        for (const caller of callers) {
          const list = jobs.list(caller)
          if (Array.isArray(list) && list.some(job => job?.owner === caller && jobActive(job))) {
            reasons.add('后台命令或任务正在运行')
            break
          }
        }
      } catch {
        reasons.add('无法读取后台任务状态，按仍有任务处理')
      }
    }

    const terminals = ctx.get('terminals')
    if (terminals) {
      try {
        for (const agent of tree) {
          if (terminals.list(agent).some(terminal => terminal?.status?.kind === 'running')) {
            reasons.add('终端正在运行')
            break
          }
        }
      } catch {
        reasons.add('无法读取终端状态，按仍有终端处理')
      }
    }

    const terminalController = ctx.get('terminalController')
    if (terminalController?.list) {
      try {
        for (const id of sessionVariants(sessionId)) {
          if (terminalController.list(id).some(terminal => terminal?.state === 'running')) {
            reasons.add('终端正在运行')
            break
          }
        }
      } catch {
        reasons.add('无法读取终端状态，按仍有终端处理')
      }
    }

    const schedule = ctx.get('schedule')
    if (schedule) {
      try {
        const entries = await schedule.catalog()
        if (entries.some(entry => scheduleInvolves(sessionId, entry))) reasons.add('还有定时提醒或计划任务待触发')
      } catch {
        reasons.add('无法读取定时提醒状态，按仍有提醒处理')
      }
    }

    return { busy: reasons.size > 0, reasons: [...reasons] }
  }

  async function anyActivity() {
    const reasons = new Set()
    const agents = ctx.get('agents')
    if (typeof agents?.list !== 'function') {
      return { busy: true, reasons: ['无法读取 Agent 状态，按仍在运行处理'] }
    }
    let allAgents
    try { allAgents = agents.list() } catch { return { busy: true, reasons: ['无法读取 Agent 状态，按仍在运行处理'] } }
    if (allAgents.some(agent => agent.status === 'running')) reasons.add('有会话或子 Agent 正在运行')

    const jobs = ctx.get('jobs')
    if (!jobs) {
      reasons.add('无法读取后台任务状态，按仍有任务处理')
    } else {
      try {
        if (jobs.list().some(jobActive)) reasons.add('有后台命令或任务正在运行')
        for (const agent of allAgents) {
          if (jobs.list(agent.id).some(job => job?.owner === agent.id && jobActive(job))) {
            reasons.add('有后台命令或任务正在运行')
            break
          }
        }
      } catch {
        reasons.add('无法读取后台任务状态，按仍有任务处理')
      }
    }

    const terminals = ctx.get('terminals')
    if (terminals) {
      try {
        for (const agent of allAgents) {
          if (terminals.list(agent).some(terminal => terminal?.status?.kind === 'running')) {
            reasons.add('有终端正在运行')
            break
          }
        }
      } catch {
        reasons.add('无法读取终端状态，按仍有终端处理')
      }
    }

    const terminalController = ctx.get('terminalController')
    if (terminalController?.list) {
      try {
        for (const id of knownSessionIds(allAgents)) {
          if (terminalController.list(id).some(terminal => terminal?.state === 'running')) {
            reasons.add('有终端正在运行')
            break
          }
        }
      } catch {
        reasons.add('无法读取终端状态，按仍有终端处理')
      }
    }

    const schedule = ctx.get('schedule')
    if (schedule) {
      try {
        const entries = await schedule.catalog()
        if (entries.some(entry => entry?.status === 'active')) reasons.add('还有定时提醒或计划任务待触发')
      } catch {
        reasons.add('无法读取定时提醒状态，按仍有提醒处理')
      }
    }

    return { busy: reasons.size > 0, reasons: [...reasons] }
  }

  function findSessionDirs(rawSessionId) {
    const raw = String(rawSessionId).replace(/^session-/, '')
    const names = new Set([String(rawSessionId), raw, `session-${raw}`])
    const found = []
    if (!existsSync(sessionsRoot)) return found
    for (const workspace of readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!workspace.isDirectory()) continue
      const directory = join(sessionsRoot, workspace.name)
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (entry.isDirectory() && names.has(entry.name)) found.push(join(directory, entry.name))
      }
    }
    return found
  }

  function projectionCacheFiles(rawSessionId) {
    const raw = String(rawSessionId).replace(/^session-/, '')
    const stems = new Set([String(rawSessionId), raw, `session-${raw}`])
    if (!existsSync(cacheRoot)) return []
    const found = []
    for (const entry of readdirSync(cacheRoot, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      const stem = entry.name.replace(/\.[^.]+$/, '')
      if (stems.has(stem)) found.push(join(cacheRoot, entry.name))
    }
    return found
  }

  function deleteSessionFiles(rawSessionId) {
    const directories = findSessionDirs(rawSessionId)
    const caches = projectionCacheFiles(rawSessionId)
    for (const file of caches) rmSync(file, { force: true })
    for (const directory of directories) rmSync(directory, { recursive: true, force: true })
    return { directories: directories.length, caches: caches.length }
  }

  async function clearSessionWorkspaceRecords(sessionId) {
    const registry = ctx.get('workspaceRegistry')
    if (!registry) throw new Error('工作区服务不可用，无法清理会话记录。')
    const variants = sessionVariants(sessionId)
    for (const id of variants) {
      await registry.unpinSession(id)
      await registry.unarchiveSession(id)
    }
    for (const workspace of registry.list()) {
      for (const id of [...(workspace.sessionIds ?? [])].filter(item => variants.has(item))) {
        await workspace.detachSession(id)
      }
    }
  }

  // Files deleted outside the plugin (PowerShell or old builds) leave workspace
  // rows behind. Remove those orphan rows at activation without restarting DSH.
  function reconcileGhostWorkspaceSessions() {
    const registry = ctx.get('workspaceRegistry')
    if (!registry?.list) return
    const active = new Set()
    try {
      for (const agent of ctx.get('agents')?.list?.() ?? []) {
        for (const id of sessionVariants(agent.id)) active.add(id)
      }
    } catch {}
    const ghosts = new Set()
    try {
      for (const workspace of registry.list()) {
        for (const id of workspace.sessionIds ?? []) {
          if (active.has(id)) continue
          if (findSessionDirs(id).length === 0 && projectionCacheFiles(id).length === 0) ghosts.add(id)
        }
      }
    } catch {
      return
    }
    for (const id of ghosts) {
      void clearSessionWorkspaceRecords(id).catch((error) => {
        console.warn(`[${PLUGIN}] ghost workspace cleanup failed`, id, error)
      })
    }
  }

  ctx.inject(['workspaceRegistry', 'agents'], () => {
    const timer = setTimeout(() => reconcileGhostWorkspaceSessions(), 1500)
    timer.unref?.()
  })

  function commandText(exec) {
    try {
      const args = exec.arguments
      if (typeof args === 'string') return args
      if (args && typeof args === 'object') {
        const pieces = [args.command, args.script, args.cmd, args.code].filter(value => typeof value === 'string')
        if (pieces.length > 0) return pieces.join('\n')
      }
      return JSON.stringify(args ?? {})
    } catch {
      return ''
    }
  }

  function isDeleteIntent(exec) {
    if (exec.name === 'ops_safe_delete') return false
    const text = commandText(exec)
    if (SHELL_TOOL.test(exec.name) && DELETE_WORD.test(text)) return true
    if (!SHELL_TOOL.test(exec.name) && FILE_DELETE_TOOL.test(exec.name)) return true
    if (exec.name === 'apply_patch' && /Delete File/i.test(text)) return true
    return false
  }

  function askDeleteApproval(agent, signal, filePath, color, purpose = 'delete', extra = '') {
    return (async () => {
      const questions = ctx.get('userQuestions')
      const verifying = purpose === 'verify'
      const isDirectory = fileStat(filePath)?.isDirectory === true
      const kind = isDirectory ? '目录' : '文件'
      const colorLabel = color === 'yellow' ? '黄色' : color === 'green' ? '绿色' : '红色'
      const id = verifying ? 'comfortable-verify-approval' : 'comfortable-delete-approval'
      const approve = verifying ? '允许标绿' : '允许本次删除'
      if (!questions?.ask) throw new Error(verifying ? '没有可用的用户确认通道，无法标绿' : '没有可用的用户确认通道，删除被拒绝')
      let answer
      try {
        answer = await questions.ask({
          questions: [{
            id,
            header: verifying ? (isDirectory ? '目录标绿确认' : '标绿确认') : (isDirectory ? '目录删除确认' : '删除确认'),
            question: verifying
              ? `Agent 请求把${colorLabel}${kind}认证为可安全删除（绿色）：\n${filePath}\n\n这不会立即删除，以后删除时不再询问。是否允许？${extra ? `\n${extra}` : ''}`
              : `Agent 请求删除${colorLabel}${kind}：\n${filePath}\n\n是否允许本次${isDirectory ? '整包' : ''}删除？${extra ? `\n${extra}` : ''}`,
            detail: verifying
              ? (isDirectory ? '仅修改插件颜色缓存，不修改真实目录；目录内子项必须已全部通过校验。' : '仅修改插件颜色缓存，不修改真实文件。绿色文件以后可以由 Agent 直接删除。')
              : (isDirectory ? '目录和其中所有子项会一起删除；以上是未通过子项的汇总。' : '确认只放行本次删除，不会把文件变绿。'),
            options: [
              { label: approve, description: verifying ? '把该路径标记为绿色。' : '只放行这次删除。' },
              { label: '拒绝', description: verifying ? '不修改颜色缓存。' : '不删除这个文件或目录。' },
            ],
          }],
          agent,
          signal,
        })
      } catch (error) {
        throw new Error(`${verifying ? '用户没有确认标绿' : '用户没有确认删除'}：${error instanceof Error ? error.message : String(error)}`)
      }
      const item = answer?.answers?.find(entry => entry.id === id)
      if (item?.selected?.length === 1 && item.selected[0] === approve && item.custom === undefined) return
      throw new Error(verifying ? '用户拒绝标绿' : '用户拒绝本次删除')
    })()
  }

  async function performSafeDelete(args, exec) {
    const agent = exec.agent
    if (!agent) throw new Error('该删除工具需要 Agent 上下文')
    const filePath = resolveToolPath(agent, args.path)
    const info = fileStat(filePath)
    if (!info) throw new Error(`文件不存在：${filePath}`)
    if (info.isDirectory && args.recursive !== true) {
      throw new Error('目标是目录；如需递归删除，请显式传入 recursive: true')
    }
    const mode = Number(state.settings.deleteMode) || 1
    const { color } = effectiveColor(filePath)
    const untrusted = mode >= 3 && info.isDirectory ? directoryUntrustedChildren(filePath) : []
    const needsVerification = color !== 'green' || untrusted.length > 0
    if (mode >= 3 && needsVerification) {
      if (mode === 3) {
        if (args.safe !== true) {
          throw new Error(info.isDirectory
            ? `ops_safe_delete 拦截：目录颜色为 ${color}，目录内还有 ${untrusted.length} 个未通过校验的子项；请自检后再次调用并传入 safe: true（或先用 ops_verify_safe_delete 逐个校验子项）。`
            : `ops_safe_delete 拦截：文件颜色为 ${color}，需要先进行安全自检；确认安全后再次调用并传入 safe: true。`
          )
        }
      } else {
        const sample = untrusted.slice(0, 8).map(item => item.path).join('\n')
        const extra = untrusted.length > 0
          ? `目录内还有 ${untrusted.length} 个未通过校验的子项，将随目录一起删除：${sample}${untrusted.length > 8 ? '\n……' : ''}`
          : ''
        await askDeleteApproval(agent, exec.signal, filePath, color, 'delete', extra)
      }
    }
    rmSync(filePath, { recursive: Boolean(info.isDirectory), force: false })
    removeColorEntriesUnder(filePath)
    saveState()
    return { path: filePath, color, deleted: true }
  }

  async function verifyFileForDelete(args, exec) {
    const agent = exec.agent
    if (!agent) throw new Error('该校验工具需要 Agent 上下文')
    const filePath = resolveToolPath(agent, args.path)
    const info = fileStat(filePath)
    if (!info) throw new Error(`文件不存在：${filePath}`)
    const mode = Number(state.settings.deleteMode) || 1
    if (mode < 3) throw new Error('绿色校验只在二档B / 三档启用')
    const { color } = effectiveColor(filePath)
    if (info.isDirectory) {
      const untrusted = directoryUntrustedChildren(filePath)
      if (untrusted.length > 0) {
        const sample = untrusted.slice(0, 5).map(item => item.path).join('\n')
        throw new Error(`目录内还有 ${untrusted.length} 个未通过校验的子项，不能直接把目录标绿；请先逐个调用 ops_verify_safe_delete：\n${sample}`)
      }
    }
    if (color === 'green') return { path: filePath, color: 'green', verifiedNow: false }
    let grantedBy = 'agent'
    if (mode === 3) {
      if (args.safe !== true) {
        throw new Error('ops_verify_safe_delete 拦截：需要先进行安全自检；确认安全后再次调用并传入 safe: true。')
      }
    } else {
      await askDeleteApproval(agent, exec.signal, filePath, color, 'verify')
      grantedBy = 'user'
    }
    setColor(filePath, 'green', { grantedBy, grantedUnderMode: mode })
    return { path: filePath, color: 'green', verifiedNow: true }
  }

  function registerTools() {
    if (deleteToolDisposers.length === 0) {
      const markColorTool = defineTool({
        name: 'ops_mark_file_color',
        description: '给真实存在的文件设置防删除缓存颜色。只能设 yellow（正在修改/不确定）或 red（稳定/默认保护）。green 只能在删除校验通过后由插件授予，不能手动设置。',
        parameters: {
          path: { type: 'string', required: true, description: '文件或目录路径，相对路径按当前会话工作目录解析。' },
          color: { type: 'string', required: true, enum: ['yellow', 'red'], description: 'yellow 表示正在频繁修改，red 表示稳定或需要保护。' },
        },
        output: {
          schema: {
            type: 'object', additionalProperties: false,
            properties: {
              path: { type: 'string', required: true },
              color: { type: 'string', required: true },
            },
          },
          render: (_args, value) => [{ type: 'text', text: `${value?.color === 'yellow' ? '黄色' : '红色'}：${value?.path}` }],
        },
        execute: async (args, exec) => {
          if (!exec.agent) throw new Error('该工具需要 Agent 上下文')
          const filePath = resolveToolPath(exec.agent, args.path)
          if (!fileStat(filePath)) throw new Error(`文件不存在：${filePath}`)
          setColor(filePath, args.color)
          return { path: filePath, color: args.color }
        },
      })
      const safeDeleteTool = defineTool({
        name: 'ops_safe_delete',
        description: '删除真实存在的文件或目录。绿色文件直接删除；红色/黄色文件在二档B需要再次调用并传入 safe: true，在三档需要用户确认。目录删除必须传 recursive: true；删除目录时还会检查其中每个子项的颜色，只要子项未通过校验，就不能因为目录本身绿色而免检。',
        parameters: {
          path: { type: 'string', required: true, description: '要删除的文件或目录。' },
          safe: { type: 'boolean', description: '二档B：完成安全自检后传 true。三档忽略此值并由用户确认。' },
          recursive: { type: 'boolean', description: '目录必须传 true 才能递归删除。' },
        },
        output: {
          schema: {
            type: 'object', additionalProperties: false,
            properties: {
              path: { type: 'string', required: true },
              color: { type: 'string', required: true },
              deleted: { type: 'boolean', required: true },
            },
          },
          render: (_args, value) => [{ type: 'text', text: `已删除（颜色 ${value?.color}）：${value?.path}` }],
        },
        execute: performSafeDelete,
      })
      const verifyTool = defineTool({
        name: 'ops_verify_safe_delete',
        description: '把真实存在的文件或目录认证为可安全删除（绿色），但不删除它。二档B需先自检、再次调用并传 safe: true；三档需要用户确认。目录内的子项必须全部先通过校验，才能把目录标绿。Agent 自证的绿色切到三档会自动变黄并重新确认。',
        parameters: {
          path: { type: 'string', required: true, description: '要认证为绿色的文件或目录。' },
          safe: { type: 'boolean', description: '二档B：安全自检完成后传 true。三档忽略此值并由用户确认。' },
        },
        output: {
          schema: {
            type: 'object', additionalProperties: false,
            properties: {
              path: { type: 'string', required: true },
              color: { type: 'string', required: true },
              verifiedNow: { type: 'boolean', required: true },
            },
          },
          render: (_args, value) => [{
            type: 'text',
            text: value?.verifiedNow
              ? `已验证为绿色：${value.path}`
              : `已经是绿色：${value.path}`,
          }],
        },
        execute: verifyFileForDelete,
      })
      deleteToolDisposers.push(ctx.tools.register(markColorTool))
      deleteToolDisposers.push(ctx.tools.register(safeDeleteTool))
      deleteToolDisposers.push(ctx.tools.register(verifyTool))
    }
  }

  function unregisterDeleteTools() {
    while (deleteToolDisposers.length > 0) {
      const dispose = deleteToolDisposers.pop()
      try { dispose?.() } catch {}
    }
  }

  function syncDeleteTools() {
    if (Number(state.settings.deleteMode) >= 3) registerTools()
    else unregisterDeleteTools()
  }

  function saveAndSync(mutator) {
    mutator()
    downgradeAgentGreensForMode(Number(state.settings.deleteMode) || 1)
    saveState()
    syncDeleteTools()
  }

  // The prompt explains the Agent-maintained colors and the deletion tool.
  const promptOrder = ctx.systemPrompt.getSectionOrder?.('PLAN_POLICY') ?? 900
  try {
    ctx.systemPrompt.section({
      name: 'comfortable-ops:file-colors',
      order: promptOrder,
      text: () => {
        const mode = Number(state.settings.deleteMode) || 1
        if (mode === 1) return ''
        if (mode === 2) {
          return '防删除二档A：删除任何真实存在的文件或目录前，先在思考中确认它确实不再需要、删除后果可接受，再执行。写代码、编辑文件不算删除。'
        }
        return [
          '防删除已开启（二档B Agent 自证 / 三档用户确认）。真实存在的文件默认红：删除前必须使用 ops_safe_delete，不要直接用 shell 删除。',
          '用 ops_mark_file_color 维护颜色：正在频繁修改或不确定时标 yellow；稳定/准备保留时标 red。绿色只能由校验工具授予，不能手动标绿。',
          '若想先把路径确定为绿色，调用 ops_verify_safe_delete：二档B需自检后连续调用并传 safe: true，三档由用户确认；它不修改真实文件也不删除。目录必须先让所有子项都变绿，才能标绿。',
          '绿色文件可直接用 ops_safe_delete 删除，不再校验；红色/黄色直接调用 ops_safe_delete 时，二档B需自检后传 safe: true，三档由用户确认。Agent 在二档B自证的绿色切到三档会自动变黄并重新确认；删除失败不会留下绿色。',
          '删除目录时会检查其中每个子项的颜色；只要还有子项未通过校验，就不能因为目录本身绿色而整批免检。读取和写代码不要改颜色。',
          '需要请求用户修改防删除档位时调用 ops_request_delete_mode，不要自行修改。',
        ].join('\n')
      },
    })
  } catch (error) {
    console.warn(`[${PLUGIN}] system prompt section failed`, error)
  }

  // Register the always-present tools.
  const requestDeleteModeTool = defineTool({
    name: 'ops_request_delete_mode',
    description: '请求用户修改防删除档位。只有用户确认后才会改变。',
    parameters: {
      mode: { type: 'integer', required: true, enum: [1, 2, 3, 4], description: '1关闭，2二档A，3二档B，4三档。' },
      reason: { type: 'string', description: '向用户说明请求调整的原因。' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          changed: { type: 'boolean', required: true },
          mode: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value?.changed ? `防删除档位已改为 ${value.mode}` : `用户拒绝修改防删除档位，仍为 ${value.mode}` }],
    },
    execute: async (args, exec) => {
      const current = Number(state.settings.deleteMode) || 1
      if (Number(args.mode) === current) return { changed: false, mode: current }
      const questions = ctx.get('userQuestions')
      if (!questions?.ask) throw new Error('没有可用的用户确认通道')
      let answer
      try {
        answer = await questions.ask({
          questions: [{
            id: 'comfortable-change-mode',
            header: '防删除模式',
            question: `Agent 请求把防删除档位从「${MODE_LABELS[current] || current}」改为「${MODE_LABELS[Number(args.mode)] || Number(args.mode)}」。${args.reason ? `\n理由：${args.reason}` : ''}\n\n是否允许？`,
            options: [
              { label: '允许', description: '用户同意修改防删除档位。' },
              { label: '拒绝', description: '保持当前档位。' },
            ],
          }],
          agent: exec.agent,
          signal: exec.signal,
        })
      } catch (error) {
        throw new Error(`用户拒绝修改防删除档位：${error instanceof Error ? error.message : String(error)}`)
      }
      const item = answer?.answers?.find(entry => entry.id === 'comfortable-change-mode')
      if (!(item?.selected?.length === 1 && item.selected[0] === '允许' && item.custom === undefined)) {
        throw new Error(`用户拒绝修改防删除档位，仍为 ${current}`)
      }
      saveAndSync(() => { state.settings.deleteMode = Number(args.mode) })
      return { changed: true, mode: Number(args.mode) }
    },
  })
  const listHiddenSessionsTool = defineTool({
    name: 'ops_list_hidden_sessions',
    description: '列出被用户折叠隐藏的会话。隐藏会话不会删除本地文件，只提供 Agent 恢复。',
    parameters: {},
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          sessions: {
            type: 'array', required: true,
            items: {
              type: 'object', additionalProperties: false,
              properties: {
                sessionId: { type: 'string', required: true },
                title: { type: 'string', required: true },
                hiddenAt: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.sessions.length === 0
          ? '没有折叠隐藏的会话。'
          : value.sessions.map(item => `${item.sessionId} ${item.title}`).join('\n'),
      }],
    },
    execute: async () => ({
      sessions: Object.values(state.hiddenSessions).map(item => ({
        sessionId: item.sessionId,
        title: item.title || '未命名',
        hiddenAt: new Date(item.hiddenAt || Date.now()).toISOString(),
      })),
    }),
  })
  const restoreHiddenSessionTool = defineTool({
    name: 'ops_restore_hidden_session',
    description: '恢复被折叠隐藏的会话（仅移除隐藏状态，不修改或删除会话文件）。参数必须是完整的 Session ID，或唯一匹配的完整会话标题；多个隐藏会话标题相同会要求改用 Session ID。',
    parameters: {
      session: { type: 'string', required: true, description: '会话 ID 或标题。' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          restored: { type: 'boolean', required: true },
          sessionId: { type: 'string', required: true },
          title: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.restored ? `已恢复会话：${value.title}` : `没有找到已隐藏的会话：${value.sessionId}` }],
    },
    execute: async (args) => {
      const needle = String(args.session || '').trim()
      if (!needle) throw new Error('必须提供完整的 Session ID 或会话标题，不能使用空字符串。')
      const items = Object.values(state.hiddenSessions)
      const exactIds = items.filter(item => item.sessionId === needle || item.sessionId.replace(/^session-/, '') === needle)
      const exactTitles = items.filter(item => (item.title || '') === needle)
      const matches = exactIds.length > 0 ? exactIds : exactTitles
      if (matches.length === 0) return { restored: false, sessionId: needle, title: needle }
      if (matches.length > 1) throw new Error(`有 ${matches.length} 个隐藏会话使用该标题，请改用完整 Session ID。`)
      const found = matches[0]
      delete state.hiddenSessions[found.sessionId]
      saveState()
      return { restored: true, sessionId: found.sessionId, title: found.title || '未命名' }
    },
  })
  ctx.tools.register(requestDeleteModeTool)
  ctx.tools.register(listHiddenSessionsTool)
  ctx.tools.register(restoreHiddenSessionTool)

  // Enable/disable the deletion tools with the selected mode.
  syncDeleteTools()
  ctx.effect(() => () => { unregisterDeleteTools() }, `${PLUGIN}: delete tools`)

  // Tool policy: the deletion bypass guard. The automatic plan feature is
  // intentionally just an invisible /plan convenience; DSH's own plan-mode
  // guidance owns what is allowed before a plan is approved.
  ctx.effect(() => ctx.tools.guard((exec) => {
    if (Number(state.settings.deleteMode) >= 3 && isDeleteIntent(exec)) {
      return '防删除拦截：请使用 ops_safe_delete 删除真实文件；可先用 ops_verify_safe_delete 预验证并标绿。绿色直接删；红色/黄色按档位返回 safe 或由用户确认；不要直接用 shell 删除。'
    }
    return undefined
  }), `${PLUGIN}: tool guard`)

  // Track and cancel main-conversation tool calls for the floating bubble.
  ctx.effect(() => ctx.on('tools/execute', async (exec, next) => {
    const agent = exec.agent
    if (!agent) return next()
    const key = `${agent.id}:${exec.callId}`
    const controller = new AbortController()
    const previous = exec.signal
    exec.signal = AbortSignal.any([previous, controller.signal])
    activeCalls.set(key, { agentId: agent.id, callId: exec.callId, toolName: exec.name, startedAt: Date.now(), controller })
    try {
      return await next()
    } finally {
      exec.signal = previous
      activeCalls.delete(key)
    }
  }), `${PLUGIN}: tool call timer`)

  // A click on the bubble's X asks the tool call to stop. Make the exact
  // cancellation wording visible to the Agent even if the tool ignored its
  // AbortSignal or used a generic cancellation error.
  ctx.effect(() => ctx.on('tools/post-execute', async (exec, result, next) => {
    const key = exec.agent ? `${exec.agent.id}:${exec.callId}` : ''
    if (key && cancelledCalls.has(key)) {
      cancelledCalls.delete(key)
      return { kind: 'block', feedback: [{ type: 'text', text: '用户要求取消本次工具调用' }] }
    }
    return next()
  }), `${PLUGIN}: tool cancellation message`)

  // Plan mode automation. This is an invisible `/plan` before each new user
  // request, not a security boundary. Do not re-enter when the user sends a
  // mid-turn steering message to a turn that is already executing.
  ctx.inject(['planMode'], (planCtx) => {
    planModeInjected = true
    const plan = () => planCtx.get('planMode')
    const mark = (agent) => {
      if (!agent || !state.settings.planAuto || !isRoot(agent)) return
      let boundary
      try { boundary = ctx.get('agents')?.turnBoundaryOf?.(agent.session) } catch {}
      if (boundary?.openTurnStartSeq != null) return
      // If the session is already in (or pending) native plan mode, do not
      // inject a second invisible /plan for an interjection.
      let current
      try { current = plan()?.get?.(agent) } catch {}
      if (current?.active || current?.pending) return
      try { plan()?.set(agent, true) } catch (error) { console.warn(`[${PLUGIN}] auto plan failed`, error) }
    }
    planCtx.effect(() => planCtx.on('agent/inbox/inserted', ({ agent, message }) => {
      if (message?.source?.kind === 'user') mark(agent)
    }))
  })

  // Local RPC used by the Client half.
  function json(res, code, body) {
    const text = JSON.stringify(body)
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': res._corsOrigin || 'null',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      'access-control-allow-headers': 'content-type,x-dsh-comfortable-ops',
      'vary': 'Origin',
    })
    res.end(text)
  }

  function allowedOrigin(origin) {
    if (!origin || origin === 'null') return origin || ''
    try {
      const parsed = new URL(origin)
      if (parsed.protocol === 'dsh-app:') return origin
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:')
        && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1')) return origin
    } catch {}
    return undefined
  }

  function readBody(req) {
    return new Promise((resolveBody, reject) => {
      let size = 0
      const chunks = []
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > 512 * 1024) {
          reject(new Error('request too large'))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8')
          resolveBody(text ? JSON.parse(text) : {})
        } catch (error) { reject(error) }
      })
      req.on('error', reject)
    })
  }

  async function handle(req, res) {
    const origin = req.headers.origin
    const allowed = allowedOrigin(origin)
    if (allowed === undefined) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('forbidden origin')
      return
    }
    res._corsOrigin = allowed
    if (req.method === 'OPTIONS') {
      const headers = {
        'access-control-allow-origin': allowed || 'null',
        'access-control-allow-methods': 'GET,POST,OPTIONS',
        'access-control-allow-headers': 'content-type,x-dsh-comfortable-ops',
        'access-control-max-age': '600',
      }
      res.writeHead(204, headers)
      res.end()
      return
    }
    if (!['GET', 'POST'].includes(req.method || '')) {
      json(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    try {
      if (req.method === 'GET' && url.pathname === '/ping') {
        json(res, 200, { ok: true, plugin: PLUGIN })
        return
      }
      if (req.method === 'GET' && url.pathname === '/state') {
        const allColors = Object.values(state.fileColors)
          .map(record => ({
            path: record.path,
            color: record.color,
            updatedAt: record.updatedAt || 0,
            ...(record.grantedBy ? { grantedBy: record.grantedBy } : {}),
            ...(record.grantedUnderMode ? { grantedUnderMode: record.grantedUnderMode } : {}),
          }))
          .sort((a, b) => b.updatedAt - a.updatedAt)
        const colors = allColors.slice(0, 200)
        json(res, 200, {
          ok: true,
          settings: state.settings,
          ignoredUpdateVersions: state.ignoredUpdateVersions,
          hiddenSessionIds: Object.keys(state.hiddenSessions),
          hiddenCount: Object.keys(state.hiddenSessions).length,
          fileColors: colors,
          fileColorCount: allColors.length,
          planAvailable: planModeInjected,
          desktop: Boolean(process.versions.electron),
          clientAliveAt,
        })
        return
      }
      if (req.method === 'GET' && url.pathname === '/ui-state') {
        json(res, 200, {
          ok: true,
          hiddenSessionIds: Object.keys(state.hiddenSessions),
          ignoredUpdateVersions: state.ignoredUpdateVersions,
        })
        return
      }
      if (req.method === 'POST' && url.pathname === '/client-alive') {
        clientAliveAt = Date.now()
        json(res, 200, { ok: true })
        return
      }
      if (req.method === 'POST' && url.pathname === '/settings') {
        const body = await readBody(req)
        if ('planAuto' in body && typeof body.planAuto === 'boolean') state.settings.planAuto = body.planAuto
        if ('deleteMode' in body) {
          const mode = Number(body.deleteMode)
          if (![1, 2, 3, 4].includes(mode)) throw new Error('deleteMode must be 1, 2, 3 or 4')
          state.settings.deleteMode = mode
          downgradeAgentGreensForMode(mode)
        }
        saveState()
        syncDeleteTools()
        json(res, 200, { ok: true, settings: state.settings })
        return
      }
      if (req.method === 'POST' && url.pathname === '/ignore') {
        const body = await readBody(req)
        const version = String(body.version || '').trim()
        if (!version) throw new Error('version required')
        if (!state.ignoredUpdateVersions.includes(version)) state.ignoredUpdateVersions.push(version)
        saveState()
        json(res, 200, { ok: true, ignoredUpdateVersions: state.ignoredUpdateVersions })
        return
      }
      if (req.method === 'POST' && url.pathname === '/unignore') {
        const body = await readBody(req)
        const version = body.version === undefined ? undefined : String(body.version)
        state.ignoredUpdateVersions = version === undefined
          ? []
          : state.ignoredUpdateVersions.filter(item => item !== version)
        saveState()
        json(res, 200, { ok: true, ignoredUpdateVersions: state.ignoredUpdateVersions })
        return
      }
      if (req.method === 'GET' && url.pathname === '/session/status') {
        const sessionId = String(url.searchParams.get('sessionId') || '')
        if (!sessionId) throw new Error('sessionId required')
        const activity = await sessionBusy(sessionId)
        json(res, 200, { ok: true, sessionId, running: activity.busy, reasons: activity.reasons })
        return
      }
      if (req.method === 'POST' && url.pathname === '/session/delete') {
        const body = await readBody(req)
        const sessionId = String(body.sessionId || '')
        if (!sessionId) throw new Error('sessionId required')
        // Direct delete of session id directory plus projection cache, followed
        // by workspace row cleanup so the sidebar cannot restore a ghost row.
        const removed = deleteSessionFiles(sessionId)
        let warning = ''
        try {
          await clearSessionWorkspaceRecords(sessionId)
        } catch (error) {
          warning = `本地数据已删除，但工作区记录清理失败：${error instanceof Error ? error.message : String(error)}`
        }
        if (removed.directories === 0 && removed.caches === 0) {
          if (warning) {
            json(res, 404, { ok: false, error: warning })
            return
          }
          json(res, 200, { ok: true, removed })
          return
        }
        json(res, 200, { ok: true, removed, ...(warning ? { warning } : {}) })
        return
      }

      if (req.method === 'POST' && url.pathname === '/restart') {
        // Host may be a Node child of the Electron desktop; no electron guard.
        json(res, 200, { ok: true })
        setTimeout(() => restartDesktop(), 400)
        return
      }
      if (req.method === 'GET' && url.pathname === '/tools/active') {
        const sessionId = String(url.searchParams.get('sessionId') || '')
        const calls = [...activeCalls.values()]
          .filter(call => !sessionId || call.agentId === sessionId)
          .map(call => ({ agentId: call.agentId, callId: call.callId, toolName: call.toolName, startedAt: call.startedAt }))
        json(res, 200, { ok: true, calls })
        return
      }
      if (req.method === 'POST' && url.pathname === '/tools/cancel') {
        const body = await readBody(req)
        const key = `${body.agentId}:${body.callId}`
        const call = activeCalls.get(key)
        if (!call) {
          json(res, 404, { ok: false, error: '该工具调用已经结束' })
          return
        }
        cancelledCalls.add(key)
        const forget = setTimeout(() => cancelledCalls.delete(key), 120_000)
        forget.unref?.()
        call.controller.abort(new Error('用户要求取消本次工具调用'))
        json(res, 200, { ok: true })
        return
      }
      json(res, 404, { ok: false, error: 'not found' })
    } catch (error) {
      json(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }

  async function dispatchApi(request) {
    const req = new Readable({ read() {} })
    req.method = String(request?.method || 'GET').toUpperCase()
    req.url = String(request?.path || '/')
    req.headers = { origin: 'http://127.0.0.1' }
    if (request?.body !== undefined) req.push(Buffer.from(JSON.stringify(request.body)))
    req.push(null)
    let text = ''
    const res = {
      _corsOrigin: 'http://127.0.0.1',
      writeHead() {},
      end(value) {
        text = typeof value === 'string' ? value : Buffer.isBuffer(value) ? value.toString('utf8') : ''
      },
    }
    await handle(req, res)
    if (!text) return { ok: false, error: 'empty internal response' }
    try { return JSON.parse(text) } catch { return { ok: false, error: 'invalid internal response' } }
  }

  async function handleConnectionRpc(endpoint, payload) {
    if (endpoint !== 'call' || !payload || typeof payload !== 'object') {
      return {
        ok: false,
        error: { code: 'comfortable-ops/invalid-request', message: 'invalid comfortable-ops request', details: {} },
      }
    }
    try {
      const data = await dispatchApi(payload)
      return { ok: true, value: data }
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'comfortable-ops/error',
          message: error instanceof Error ? error.message : String(error),
          details: {},
        },
      }
    }
  }

  // DSH 0.2.2's HostConnectionService.rpc.handle internally touches
  // `connection.ctx.webServer`, but the connection plugin itself does not
  // inject webServer, so that factory throws "cannot get property webServer
  // without inject". Register the same authenticated RPC route directly with
  // our injected webServer, using connection.admit(req) for authentication.
  async function handleWebRpc(req, res) {
    let admission
    try {
      admission = ctx.get('connection').admit(req)
    } catch (error) {
      res.writeHead(403)
      res.end('forbidden')
      return
    }
    if ('rejection' in admission) {
      res.writeHead(admission.rejection)
      res.end(admission.rejection === 401 ? 'unauthorized' : 'forbidden')
      return
    }
    if (admission.peer?.principal?.kind !== 'owner') {
      res.writeHead(403)
      res.end('forbidden')
      return
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const endpoint = url.pathname.startsWith('/comfortable-ops/')
      ? url.pathname.slice('/comfortable-ops/'.length)
      : undefined
    if (req.method !== 'POST' || endpoint !== 'call') {
      res.writeHead(404)
      res.end('not found')
      return
    }
    let body
    try {
      body = await readBody(req)
    } catch (error) {
      res.writeHead(400)
      res.end(error instanceof Error ? error.message : 'bad request')
      return
    }
    if (!body || body.type !== 'client-request' || typeof body.rpcId !== 'string' || body.method !== endpoint) {
      res.writeHead(400)
      res.end('invalid rpc request')
      return
    }
    let result
    try {
      result = await handleConnectionRpc(endpoint, body.payload)
    } catch (error) {
      res.writeHead(500)
      res.end(error instanceof Error ? error.message : 'handler failure')
      return
    }
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result }))
  }

  const webServer = ctx.get('webServer')
  const connection = ctx.get('connection')
  if (!webServer?.register || !connection?.admit) {
    console.warn(`[${PLUGIN}] authenticated web routing services unavailable; client UI cannot reach the plugin`)
  } else {
    ctx.effect(
      () => webServer.register({
        kind: 'prefix',
        path: '/comfortable-ops',
        handler: handleWebRpc,
      }),
      `${PLUGIN}: authenticated web RPC route`,
    )
  }

  function restartDesktop() {
    try {
      const appExe = process.execPath
      const imageName = appExe.replace(/^.*[\\/]/, '')
      const appDir = appExe.replace(/[\\/][^\\/]*$/, '')
      const taskName = `DSHRestart-${Date.now()}`
      const psQuote = (value) => `'${String(value).replaceAll("'", "''")}'`
      const scriptPath = join(homedir(), '.dsh', `${taskName}.ps1`)
      const script = [
        '$ErrorActionPreference = "SilentlyContinue"',
        'Start-Sleep -Milliseconds 2000',
        `& schtasks.exe /Delete /TN ${psQuote(taskName)} /F | Out-Null`,
        `& taskkill.exe /F /IM ${psQuote(imageName)} /T | Out-Null`,
        'Start-Sleep -Milliseconds 3000',
        `Start-Process -FilePath ${psQuote(appExe)} -WorkingDirectory ${psQuote(appDir)}`,
        'Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue',
      ].join('\r\n')
      writeFileSync(scriptPath, script, 'utf8')
      // Task Scheduler launches hidden PowerShell outside the DSH process/job
      // tree, so it survives the kill and relaunches the same executable path.
      const create = spawn('schtasks.exe', [
        '/Create', '/TN', taskName,
        '/TR', `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "${scriptPath}"`,
        '/SC', 'ONCE', '/ST', '00:00', '/F',
      ], { stdio: 'ignore', windowsHide: true })
      create.on('close', () => {
        spawn('schtasks.exe', ['/Run', '/TN', taskName], { stdio: 'ignore', windowsHide: true })
      })
    } catch (error) {
      console.warn(`[${PLUGIN}] restart task failed`, error)
    }
  }

}
