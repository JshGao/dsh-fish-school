/**
 * PTC 变体的中文使用说明。由于鱼群 persona 使用 complete 模式，PTC 执行器
 * 自带的 tools:sdk 系统提示词区段会被抑制；这里给模型一份等价的最小中文
 * 说明，确保它能写 run_code 并把多次工具调用合并到一次程序里。
 */

const SNIPPETS = {
  bash: "tools.bash({ command: '...', description: '...' })",
  pwsh: "tools.pwsh({ command: '...', description: '...' })",
  read: "tools.read({ file_path: '...' })",
  read_image: "tools.read_image({ file_path: '...' })",
  write: "tools.write({ file_path: '...', content: '...' })",
  edit: "tools.edit({ file_path: '...', old_string: '...', new_string: '...' })",
  apply_patch: "tools.apply_patch({ ... })",
  glob: "tools.glob({ pattern: '...' })",
  grep: "tools.grep({ pattern: '...', path: '...', include: '...' })",
  web_search: "tools.web_search({ query: '...' })",
  web_fetch: "tools.web_fetch({ url: '...' })",
  job_output: "tools.job_output({ task_id: '...' })",
  job_list: "tools.job_list({})",
  job_kill: "tools.job_kill({ task_id: '...' })",
  todo_write: "tools.todo_write({ todos: [...] })",
  skill: "tools.skill({ name: 'fish-worker' })",
  present: "tools.present({ files: [...] })",
  ask_user_question: "tools.ask_user_question({ questions: [...] })",
  terminal_open: "tools.terminal_open({ type: 'shell', ... })",
  terminal_send: "tools.terminal_send({ sessionId: '...', text: '...' })",
  terminal_read: "tools.terminal_read({ sessionId: '...' })",
  terminal_close: "tools.terminal_close({ sessionId: '...' })",
  fish_report: "tools.fish_report({ outcome: 'done', summary: '...', evidence_refs: [...] })",
  fish_crew: "tools.fish_crew({ focus: [...], wait: true, until: 'settled' })",
  fish_deploy: "tools.fish_deploy({ fish: [{ preset: 'fish-builder', contract_version: 3, request_key: '...', required_actions: ['write', 'exec', 'report'], objective: '...', write_scope: ['...'], acceptance: ['...'], limits: { wall_minutes: 40 } }] })",
  fish_guide: "tools.fish_guide({ task_id: '...', mode: 'guide', message: '...' })",
  fish_findings: "tools.fish_findings({ findings: [...] })",
  fish_probe: "tools.fish_probe({ paths: [...] })",
}

/**
 * 生成某个角色可用的 PTC 中文说明。
 * @param {readonly string[]} toolNames 该预设实际挂载的工具名。
 * @returns {string}
 */
export function buildPtcGuide(toolNames = []) {
  const available = [...new Set(toolNames.filter(name => SNIPPETS[name] !== undefined))].sort()
  const lines = [
    '',
    '## PTC 程序化执行',
    '本任务使用 PTC 执行器：你只能直接调用 `run_code`，其他工具都要在程序里通过 `tools.<工具名>({...})` 调用。',
    '`run_code({ code, description })` 的 `code` 是 TypeScript 程序。使用 `await`、`Promise.all`、`try/catch`，用 `inspect(...)` 显示结果。避免顶层 `return`。',
    '独立只读调用可以并行；写文件和执行命令请按依赖顺序 `await`；失败会抛出 `ToolCallError`，可捕获后继续。',
    '工具示例以当前任务授权为准，调用委派工具前先检查对应函数是否存在。',
    ...available.map(name => '- ' + SNIPPETS[name]),
    ...(available.includes('glob') && available.includes('read') ? [
      '并行读取示例',
      '```ts',
      'inspect(await Promise.all([',
      "  tools.glob({ pattern: 'src/**/*' }),",
      "  tools.read({ file_path: 'package.json' }),",
      ']))',
      '```',
    ] : []),
    ...(available.includes('fish_report') ? [
      '任务结束时用 `tools.fish_report({ stage: "final", ... })` 提交最终回执，并让它成为程序的最后一步。阶段证据用 `stage: "checkpoint"`。',
    ] : []),
    ...(available.includes('fish_crew') ? ['获准二级派工并挂载 `tools.fish_crew` 后，可用它等待或查看台账。'] : []),
  ]
  return lines.join('\n')
}
