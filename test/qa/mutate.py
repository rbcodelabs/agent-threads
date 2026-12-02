import re,sys
m=sys.argv[1]
def sub(path, fn):
    s=open(path).read(); n=fn(s); assert n!=s, f'mutation {m} did not change {path}'; open(path,'w').write(n)
C='src/orchestratorChip.ts'; K='src/KanbanView.ts'; M='src/orchestratorChipModel.ts'
if m=='M1': sub(K, lambda s: re.sub(r"\? new Map\(Array\.from\(orchestrators\.byProject\)\.filter\(\(\[, t\]\) => chipOpensPopover\(liveChipState\(this\.manager, t\)\)\)\)", "? new Map<string, Thread>()", s))
if m=='M2': sub(C, lambda s: re.sub(r"\n\s*// Prompts queue per thread.*?\n\s*guard: \{.*?\n\s*\},\n\s*\}\);\n", "\n            });\n", s, flags=re.S))
if m=='M3': sub(C, lambda s: s.replace("if (!manager.hasPendingQuestion(thread.id)) { if (active) active.signature = ''; refreshContent(); return; }",""))
if m=='M4': sub(M, lambda s: s.replace("if (grouping !== 'status') return [];","return [];"))
if m=='M5': sub(C, lambda s: s.replace("  chip.setAttribute('aria-expanded', 'true');\n  refreshContent();\n","  chip.setAttribute('aria-expanded', 'true');\n"))
if m=='M6': sub(K, lambda s: s.replace("event.type === 'pending_plan_changed' ||\n      event.type === 'plan_ready' ||\n      event.type === 'plan_transition_error'","event.type === 'plan_transition_error'"))
if m=='M7': sub('src/AgentDashboard.ts', lambda s: s.replace("closeOrchestratorPopoverFor('agents');",""))
if m=='M8': sub(C, lambda s: s.replace("if (active && !active.chip.isConnected) closePopover(false);",""))
if m=='M9': sub(C, lambda s: s.replace("chip.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') e.stopPropagation(); });",""))
if m=='M10': sub(M, lambda s: s.replace("if (naturalHeight <= below || below >= above) {","if (true) {"))
if m=='M11': sub(M, lambda s: s.replace("if (flags.hasProposedReply) kinds.push('reply');","").replace("if ((flags.pendingDecisionCount ?? 0) > 0) kinds.push('decision');",""))
if m=='M12': sub(C, lambda s: s.replace("if (active && active.key === spec.key && active.deps.viewId === deps.viewId) rebindActive","if (active && active.key === spec.key) rebindActive"))
if m=='M13': sub('src/AgentDashboard.ts', lambda s: s.replace("for (const [projectId] of orchestrators.byProject) {","for (const [projectId] of []) {"))
