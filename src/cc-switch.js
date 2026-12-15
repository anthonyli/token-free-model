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

export const ccSwitchApps = catalog.filter(([, name]) => name)
  .map(([id, name, format = 'openai_chat']) => ({ id, name, format }));
export const ccSwitchOrder = catalog.map(([id]) => id);
