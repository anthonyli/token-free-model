// CC Switch 4.0.55: appSpecs.ts order and AppGlyph.tsx labels. Retain
// unsupported IDs as ordering anchors, never as selectable destinations.
const catalog = [
  ['claude', 'Claude Code', 'anthropic'],
  ['claude-desktop', 'Claude Desktop', 'anthropic'],
  ['codex', 'Codex', 'openai_responses'],
  ['gemini'],
  ['grokbuild', 'Grok Build', 'openai_responses'],
  ['opencode', 'OpenCode'],
  ['openclaw', 'OpenClaw'],
  ['hermes', 'Hermes'],
  ['pi', 'Pi'],
  ['mcode', 'MiniMax Code'],
  ['kimi', 'Kimi Code'],
  ['dsh', 'DeepSeek Harness'],
  ['agy', 'Antigravity'],
  ['omp', 'Oh My Pi'],
  ['copilot', 'Copilot CLI'],
  ['workbuddy', 'WorkBuddy'],
  ['codebuddy'],
  ['zcode', 'ZCode'],
  ['qoder'],
];

// CC Switch 4.0.55 uses "enabled" to add these providers alongside others.
// For switching clients (including agy), keep immediate switching opt-in.
const additive = new Set([
  'opencode', 'openclaw', 'hermes', 'pi', 'mcode', 'kimi', 'dsh', 'omp', 'copilot', 'workbuddy', 'zcode',
]);

export const ccSwitchApps = catalog.filter(([, name]) => name)
  .map(([id, name, format = 'openai_chat']) => ({ id, name, format, additive: additive.has(id) }));
export const ccSwitchOrder = catalog.map(([id]) => id);

// OpenCode sends a separate Chat request after each tool result. Only inspect
// completed, single-command turns in this request. Never retain command text.
export function repeatedOpenCodeShell({ messages, tools, tool_choice }) {
  const repeats = 3;
  if (tool_choice === 'none' || !tools?.length || messages.length < repeats * 2) return false;
  let previous;
  for (let i = 0; i < repeats; i++) {
    const result = messages.at(-1 - i * 2), assistant = messages.at(-2 - i * 2);
    if (result.role !== 'tool' || assistant.role !== 'assistant' || assistant.tool_calls?.length !== 1) return false;
    const [call] = assistant.tool_calls;
    const { name, arguments: raw } = call.function;
    if ((name !== 'bash' && name !== 'shell') || call.id !== result.tool_call_id) return false;
    if (!previous && !tools.some(t => t.function.name === name)) return false;
    let args;
    try { args = JSON.parse(raw); } catch { return false; }
    if (typeof args?.command !== 'string' || !args.command.trim()) return false;
    // Call IDs and human-readable descriptions change even for identical commands.
    const signature = JSON.stringify([name, args.command, args.workdir, args.timeout, result.content]);
    if (previous && previous !== signature) return false;
    previous = signature;
  }
  return true;
}
