/**
 * 鱼群战术：受管子代理（鱼）的工具入口。
 *
 * 只注册在子代理 preset 内，提供：
 * - `fish_report`：向直属父代理提交短回执（结构化、有长度上限）；
 * - `fish_crew`：查看自己与后代的任务状态（模块负责人用）。
 *
 * 主控的工具入口在 `@local/dsh-fish-school/tools`；两者不要整包互挂，
 * 否则工人会拿到 preset 管理与全树调度能力。
 */

import { registerCoordination, fishToolRegistrar, fishOutputs } from '../lib/tool-contracts.js'

export const name = 'fish-worker-tools'
export const inject = ['loader', 'tools', 'fishSchool']

/** 渲染回执确认。 */
function renderReport(value) {
  return [{
    type: 'text',
    text: `${value.stage === 'checkpoint' ? '阶段证据已保存' : '最终回执已提交'}（任务 ${value.task_id}，结果 ${value.outcome}，台账修订号 ${value.revision}${value.truncated ? '；内容超出长度限制，已截断' : ''}）。`,
  }]
}

/**
 * 注册受管子代理工具。
 * @param {import('@deepseek-ai/cordis').Context} ctx 子代理 preset 的上下文。
 * @param {object} config 插件配置（当前无字段）。
 */
export async function apply(ctx, config = {}) {
  const service = ctx.fishSchool

  // 预算与只读守卫：在任何工具 dispatch 之前拦截（同一调用 ID 只判定一次）。
  const checked = new WeakSet()
  ctx.tools.guard(exec => checked.has(exec.token) ? undefined : '本次调用尚未通过任务权限与预算检查。')
  ctx.on('tools/pre-execute', async (exec, next) => {
    let verdict
    try {
      verdict = await service.guardToolCall(exec.agent, exec.name, exec.arguments, exec.token, exec.signal)
    } catch (error) {
      return { kind: 'deny', reason: `任务权限或预算检查失败：${error.message}` }
    }
    if (verdict !== undefined) return verdict
    checked.add(exec.token)
    return next()
  })

  ctx.on('tools/result', exec => { service.finishToolCall(exec.agent, exec.token) })

  const register = await fishToolRegistrar(ctx)

  // ───────────────────────── fish_report ─────────────────────────
  register({
    name: 'fish_report',
    description: '保存阶段证据或提交最终回执。向直属负责人给出结论、可复核的证据和所需支持。',
    parameters: {
      stage: { type: 'string', enum: ['checkpoint', 'final'], description: '阶段：阶段证据（checkpoint）保存后继续工作；最终回执（final）提交后结束本轮，不再调用工具。默认最终回执。' },
      outcome: {
        type: 'string',
        required: true,
        enum: ['done', 'partial', 'blocked'],
        description: '结论：完成（done）表示按验收标准完成；部分完成（partial）表示部分完成或到达预算上限；阻塞（blocked）表示被阻塞或缺少必要信息。',
      },
      summary: {
        type: 'string',
        required: true,
        description: '不超过 200 字，只写决定下一步所需的信息；不要粘贴代码或日志。',
      },
      evidence_refs: {
        type: 'array',
        items: { type: 'string' },
        description: '最多 3 个证据引用（文件路径、截图路径、命令输出文件路径）。',
      },
      needs: {
        type: 'string',
        description: '阻塞（blocked）或需要其他模块/负责人行动时写清需要什么；否则省略。',
      },
      candidate: {
        type: 'object',
        additionalProperties: true,
        description: '交付候选：构建哈希、入口与文件哈希；审查将绑定这个版本。',
        properties: {
          sha256: { type: 'string', description: '入口或构建产物的 SHA-256 哈希。' },
          entry: { type: 'string', description: '入口文件（相对工作目录）。' },
          built_at: { type: 'string', description: '构建时间（ISO 8601）。' },
          files: { type: 'object', additionalProperties: true, description: '相对路径到 SHA-256 哈希的文件表。' },
        },
      },
    },
    output: { schema: fishOutputs.fish_report, render: (_args, value) => renderReport(value) },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('fish_report 需要一个调用它的 agent')
      const stage = args.stage ?? 'final'
      const result = await service.report(exec.agent, {
        stage,
        outcome: args.outcome,
        summary: args.summary,
        evidence_refs: args.evidence_refs ?? [],
        ...(args.needs === undefined ? {} : { needs: args.needs }),
        ...(args.candidate === undefined ? {} : { candidate: args.candidate }),
      })
      // 最终回执意味着本轮工作结束；阻止模型在同一轮继续发起工具调用。
      if (stage === 'final') exec.concludeTurn?.()
      return result
    },
  })

  // 审查鱼可为自己负责的任务记录逐条发现；主控侧也有同名工具，走主控权限。
  register({
    name: 'fish_findings',
    description: '记录审查发现：需求编号、判定、证据、修法与严重度；主控会把阻断/重要发现转成返工任务。',
    parameters: {
      findings: {
        type: 'array',
        required: true,
        description: '审查发现列表。',
        items: {
          type: 'object',
          additionalProperties: true,
          properties: {
            requirement_id: { type: 'string', description: '对应需求编号。' },
            verdict: { type: 'string', enum: ['pass', 'partial', 'fail', 'unverified'], description: '该需求判定：通过（pass）、部分通过（partial）、不通过（fail）、未验证（unverified）。' },
            evidence: { type: 'string', description: '证据（图/命令/文件:行号）。' },
            fix: { type: 'string', description: '可执行的修法。' },
            severity: { type: 'string', enum: ['blocking', 'major', 'minor'], description: '严重度：阻断（blocking）、重要（major）、次要（minor）。' },
          },
        },
      },
    },
    output: {
      schema: fishOutputs.fish_findings,
      render: (_args, value) => [{ type: 'text', text: `已记录 ${value.task_id} 的审查发现，修订号 ${value.revision}。` }],
    },
    execute: (args, exec) => service.reportFindings(exec.agent, args.findings, exec.signal),
  })

  registerCoordination(ctx, register, { when: ({ agent }) => service.canDelegate(agent) })

  if (config.probe) {
    register({
      name: 'fish_probe',
      description: '只读查看工作目录和给定路径的存在性、类型及大小，适合派工前核对环境。',
      parameters: { paths: { type: 'array', items: { type: 'string' }, description: '最多十六个待检查路径。省略时只返回当前工作目录。' } },
      output: { schema: { type: 'object', additionalProperties: true, properties: {
        cwd: { type: 'string', description: '会话的当前工作目录。' },
        entries: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '各路径的实际文件状态。' },
      } }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      isConcurrencySafe: () => true,
      async execute({ paths = [] }, exec) {
        if (paths.length > 16) throw new Error('一次最多检查十六个路径')
        const cwd = await ctx.get('workingDirectory').ensure(exec.agent, exec.signal)
        const entries = await Promise.all(paths.map(async path => {
          const target = await ctx.get('fs').resolve(path, { cwd, signal: exec.signal })
          const info = await ctx.get('fs').stat(target, exec.signal)
          return { path, exists: Boolean(info), type: info?.type, size: info?.size }
        }))
        return { cwd, entries }
      },
    })
  }
}
