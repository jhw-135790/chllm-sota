/**
 * Persistent activity ledger for multi-model collaboration.
 *
 * Records are append-only JSONL snapshots: readers keep the last snapshot for
 * each id. The ledger intentionally has no dependency on DSH so it can be
 * unit-tested and inspected with ordinary tools.
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const USAGE_FIELDS = [
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'reasoningTokens',
  'totalTokens',
]

function firstNumber(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  }
  return undefined
}

export function zeroUsage() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
  }
}

/**
 * Normalize DSH TokenUsage (uncached input + cache fields are disjoint) and
 * CLI usage variants into one plain JSON object. Reasoning tokens are kept as
 * a detail counter and are not added to totalTokens a second time.
 */
export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null
  const inputTokens = firstNumber(raw.inputTokens, raw.input_tokens, raw.inputOther, raw.input_other)
  const outputTokens = firstNumber(raw.outputTokens, raw.output_tokens, raw.output)
  const cacheReadTokens = firstNumber(raw.cacheReadTokens, raw.cache_read_tokens, raw.inputCacheRead, raw.input_cache_read)
  const cacheWriteTokens = firstNumber(raw.cacheWriteTokens, raw.cache_write_tokens, raw.inputCacheCreation, raw.input_cache_creation)
  const reasoningTokens = firstNumber(raw.reasoningTokens, raw.reasoning_tokens, raw.thinkingTokens, raw.thinking_tokens)
  const reportedTotal = firstNumber(raw.totalTokens, raw.total_tokens)
  if (inputTokens === undefined && outputTokens === undefined && cacheReadTokens === undefined
    && cacheWriteTokens === undefined && reasoningTokens === undefined && reportedTotal === undefined) {
    return null
  }
  const input = inputTokens ?? 0
  const output = outputTokens ?? 0
  const cacheRead = cacheReadTokens ?? 0
  const cacheWrite = cacheWriteTokens ?? 0
  return {
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    reasoningTokens: reasoningTokens ?? 0,
    totalTokens: reportedTotal ?? (input + output + cacheRead + cacheWrite),
  }
}

export function addUsage(left, right) {
  const a = normalizeUsage(left)
  const b = normalizeUsage(right)
  if (!a) return b
  if (!b) return a
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  }
}

function clampNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function addToBucket(bucket, record) {
  bucket.calls += 1
  bucket.statuses[record.status] = (bucket.statuses[record.status] ?? 0) + 1
  if (Number.isFinite(record.durationMs)) bucket.durationMs += record.durationMs
  const usage = normalizeUsage(record.usage)
  if (usage) {
    for (const field of USAGE_FIELDS) bucket.usage[field] += usage[field]
  }
  if (record.role && bucket.roles && !bucket.roles.includes(record.role)) bucket.roles.push(record.role)
  if (record.provider && !bucket.providers.includes(record.provider)) bucket.providers.push(record.provider)
}

function finishBucket(bucket) {
  return {
    ...bucket,
    working: (bucket.statuses.running ?? 0) > 0,
    averageDurationMs: bucket.calls > 0 ? Math.round(bucket.durationMs / bucket.calls) : 0,
  }
}

/**
 * In-memory state plus optional JSONL persistence. Writes are synchronous and
 * best-effort: a broken log path never breaks a model call or delegation.
 */
export class ActivityLog {
  constructor({ path = null, now = Date.now, onWriteError = null } = {}) {
    this.path = path
    this.now = now
    this.onWriteError = onWriteError
    this.records = new Map()
    this.order = []
    this.persistenceError = null
    if (this.path) {
      try {
        mkdirSync(dirname(this.path), { recursive: true })
        this.#load()
      } catch (error) {
        this.#reportError(error)
      }
    }
  }

  #reportError(error) {
    this.persistenceError = error instanceof Error ? error.message : String(error)
    try { this.onWriteError?.(error) } catch {}
  }

  #load() {
    if (!existsSync(this.path)) return
    const text = readFileSync(this.path, 'utf8')
    let changed = false
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      let record
      try { record = JSON.parse(line) } catch { continue }
      if (!record || typeof record.id !== 'string') continue
      if (!this.records.has(record.id)) this.order.push(record.id)
      this.records.set(record.id, record)
    }
    const now = this.now()
    for (const record of this.records.values()) {
      if (record.status !== 'running') continue
      record.status = 'interrupted'
      record.finishedAt = new Date(now).toISOString()
      const started = Date.parse(record.startedAt)
      record.durationMs = Number.isFinite(started) ? Math.max(0, now - started) : null
      record.error = record.error || '上次运行在记录结束前中断。'
      this.#append(record)
      changed = true
    }
    // `changed` only documents that the load-time reconciliation wrote notes;
    // the method intentionally returns nothing.
    void changed
  }

  #append(record) {
    if (!this.path) return
    try {
      appendFileSync(this.path, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 })
      this.persistenceError = null
    } catch (error) {
      this.#reportError(error)
    }
  }

  /**
   * Rewrite the JSONL file from the current latest-snapshot map. Deletions must
   * drop every historical snapshot of a removed id, so a simple append cannot
   * express them. Write a sibling temp file first and replace atomically; on
   * failure the caller restores the in-memory maps and surfaces the error.
   */
  #persistAll() {
    if (!this.path) return
    const tempPath = `${this.path}.${process.pid}.${this.now()}.tmp`
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      const lines = []
      for (const id of this.order) {
        const record = this.records.get(id)
        if (record) lines.push(JSON.stringify(record))
      }
      writeFileSync(tempPath, lines.length ? `${lines.join('\n')}\n` : '', { encoding: 'utf8', mode: 0o600 })
      renameSync(tempPath, this.path)
      this.persistenceError = null
    } catch (error) {
      try { unlinkSync(tempPath) } catch {}
      this.#reportError(error)
      throw error
    }
  }

  #clone(record) {
    return structuredClone(record)
  }

  startRecord(input = {}) {
    const now = this.now()
    const id = input.id || randomUUID()
    const usage = normalizeUsage(input.usage)
    const record = {
      id,
      kind: 'model_call',
      role: 'unknown',
      transport: 'dsh',
      model: 'unknown',
      provider: null,
      status: 'running',
      prompt: null,
      ...input,
      usage,
      startedAt: input.startedAt || new Date(now).toISOString(),
      finishedAt: null,
      durationMs: null,
      error: null,
      finishReason: null,
    }
    if (!this.records.has(id)) this.order.push(id)
    this.records.set(id, record)
    this.#append(record)
    return this.#clone(record)
  }

  updateRecord(id, patch = {}) {
    const current = this.records.get(id)
    if (!current) return null
    const next = { ...current, ...patch, id, usage: patch.usage !== undefined ? normalizeUsage(patch.usage) : current.usage }
    this.records.set(id, next)
    this.#append(next)
    return this.#clone(next)
  }

  addUsage(id, usage) {
    const current = this.records.get(id)
    if (!current) return null
    const nextUsage = addUsage(current.usage, usage)
    if (!nextUsage) return this.#clone(current)
    const next = { ...current, usage: nextUsage }
    this.records.set(id, next)
    this.#append(next)
    return this.#clone(next)
  }

  assignAgentRole(agentId, role, delegationId = null) {
    let changed = false
    for (const record of this.records.values()) {
      if (record.agentId !== agentId || record.kind !== 'model_call') continue
      const next = {
        ...record,
        role,
        ...(delegationId ? { delegationId } : {}),
      }
      this.records.set(record.id, next)
      this.#append(next)
      changed = true
    }
    return changed
  }

  /** Sum token counters of all model calls linked to one native delegation. */
  usageForDelegation(delegationId) {
    let total = null
    for (const record of this.records.values()) {
      if (record.kind !== 'model_call' || record.delegationId !== delegationId) continue
      total = addUsage(total, record.usage)
    }
    return total
  }

  recomputeDelegationUsage(delegationId) {
    const record = this.records.get(delegationId)
    if (!record || record.kind !== 'delegation') return null
    const usage = this.usageForDelegation(delegationId)
    if (!usage) return usage
    const next = { ...record, usage }
    this.records.set(record.id, next)
    this.#append(next)
    return usage
  }

  finishRecord(id, patch = {}) {
    const current = this.records.get(id)
    if (!current) return null
    const endMs = patch.finishedAt === undefined ? this.now() : Date.parse(patch.finishedAt)
    const safeEnd = Number.isFinite(endMs) ? endMs : this.now()
    const startMs = Date.parse(current.startedAt)
    const mergedUsage = patch.usage === undefined ? current.usage : addUsage(current.usage, patch.usage)
    const next = {
      ...current,
      ...patch,
      id,
      status: patch.status || 'completed',
      usage: mergedUsage,
      finishedAt: new Date(safeEnd).toISOString(),
      durationMs: Number.isFinite(startMs) ? Math.max(0, safeEnd - startMs) : null,
    }
    this.records.set(id, next)
    this.#append(next)
    return this.#clone(next)
  }

  /**
   * Permanently remove one record. Running records are never removable so a
   * stream/task in progress cannot lose its end-of-run update target.
   */
  deleteRecord(id) {
    const current = this.records.get(id)
    if (!current) return { ok: false, reason: 'not-found', id }
    if (current.status === 'running') return { ok: false, reason: 'running', id }
    const previousOrder = this.order
    this.order = this.order.filter((entry) => entry !== id)
    this.records.delete(id)
    try {
      this.#persistAll()
    } catch (error) {
      this.order = previousOrder
      this.records.set(id, current)
      throw error
    }
    return { ok: true, id }
  }

  /**
   * Remove all non-running records while keeping running work intact. Returns
   * the number cleared and the number of running records kept.
   */
  clearHistory() {
    const removable = []
    let kept = 0
    for (const id of this.order) {
      const record = this.records.get(id)
      if (!record) continue
      if (record.status === 'running') kept += 1
      else removable.push(id)
    }
    if (!removable.length) return { cleared: 0, kept }
    const previousOrder = this.order
    const previousRecords = new Map(this.records)
    const removeSet = new Set(removable)
    this.order = this.order.filter((id) => !removeSet.has(id))
    for (const id of removable) this.records.delete(id)
    try {
      this.#persistAll()
    } catch (error) {
      this.order = previousOrder
      this.records = previousRecords
      throw error
    }
    return { cleared: removable.length, kept }
  }

  get(id) {
    const record = this.records.get(id)
    return record ? this.#clone(record) : null
  }

  list({ limit = 100, offset = 0, kind, role, model, status, sessionId } = {}) {
    const records = []
    for (let index = this.order.length - 1; index >= 0; index -= 1) {
      const record = this.records.get(this.order[index])
      if (!record) continue
      if (kind && record.kind !== kind) continue
      if (role && record.role !== role) continue
      if (model && record.model !== model) continue
      if (status && record.status !== status) continue
      if (sessionId && record.sessionId !== sessionId && record.parentSessionId !== sessionId) continue
      records.push(this.#clone(record))
    }
    const safeLimit = Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : 100
    const safeOffset = Number.isFinite(offset) && offset >= 0 ? Math.floor(offset) : 0
    return records.slice(safeOffset, safeOffset + safeLimit)
  }

  summary() {
    const byModel = new Map()
    const byRole = new Map()
    const totals = {
      modelCalls: 0,
      delegations: 0,
      running: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      interrupted: 0,
      durationMs: 0,
      usage: zeroUsage(),
    }
    for (const record of this.records.values()) {
      if (record.status && Object.hasOwn(totals, record.status)) totals[record.status] += 1
      if (record.kind === 'delegation') {
        totals.delegations += 1
        continue
      }
      if (record.kind !== 'model_call' && record.kind !== 'cli_call') continue
      totals.modelCalls += 1
      totals.durationMs += clampNumber(record.durationMs)
      const usage = normalizeUsage(record.usage)
      if (usage) {
        for (const field of USAGE_FIELDS) totals.usage[field] += usage[field]
      }
      const modelKey = record.model || 'unknown'
      let modelBucket = byModel.get(modelKey)
      if (!modelBucket) {
        modelBucket = { model: modelKey, roles: [], providers: [], calls: 0, statuses: {}, durationMs: 0, usage: zeroUsage() }
        byModel.set(modelKey, modelBucket)
      }
      addToBucket(modelBucket, record)
      const roleKey = record.role || 'unknown'
      let roleBucket = byRole.get(roleKey)
      if (!roleBucket) {
        roleBucket = { role: roleKey, models: [], providers: [], calls: 0, statuses: {}, durationMs: 0, usage: zeroUsage() }
        byRole.set(roleKey, roleBucket)
      }
      addToBucket(roleBucket, record)
      if (!roleBucket.models.includes(modelKey)) roleBucket.models.push(modelKey)
    }
    return {
      generatedAt: new Date(this.now()).toISOString(),
      totals,
      byModel: [...byModel.values()].map(finishBucket),
      byRole: [...byRole.values()].map(finishBucket),
    }
  }
}
