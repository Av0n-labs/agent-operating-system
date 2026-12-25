import path from 'node:path';
import os from 'node:os';

export const VALID_ROUTER_POLICIES = new Set(['cost-saver', 'balanced', 'performance', 'local-only', 'claude-first']);
export const VALID_VOICE_ENGINES = new Set(['local', 'openai-live']);
export const VALID_ACCENT_THEMES = new Set(['ember', 'stark', 'cyan', 'emerald', 'amber', 'violet', 'crimson']);

/**
 * Default SHADOW OS capabilities & customization schema:
 * - Claude Code primary backend
 * - Cortex secondary backend
 * - ASMOSS local model (cost-saving + high-performance)
 * - J model routing engine
 * - Local Voice + OpenAI Live Voice
 * - Obsidian vault integration
 * - Full OS customization
 */
export function createDefaultCapabilities() {
  return {
    backends: {
      primary: 'claude-code',
      secondary: 'cortex',
      claudeCode: {
        enabled: true,
        preferCli: true,
        cliCommand: 'claude',
        model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-20250514',
        permissionMode: 'default',
        workingDir: '',
      },
      cortex: {
        enabled: true,
        endpoint: process.env.CORTEX_ENDPOINT || 'http://127.0.0.1:39281/v1/chat/completions',
        model: process.env.CORTEX_MODEL || 'asmoss',
        fallbackToOllama: true,
        ollamaEndpoint: process.env.OLLAMA_HOST || 'http://127.0.0.1:11434',
        temperature: 0.25,
        maxTokens: 4096,
        hasApiKey: false,
        maskedKey: '',
      },
    },
    localModel: {
      name: 'ASMOSS',
      modelId: process.env.ASMOSS_MODEL || 'asmoss',
      provider: 'cortex', // 'cortex' | 'ollama' | 'auto'
      endpoint: process.env.ASMOSS_ENDPOINT || process.env.CORTEX_ENDPOINT || 'http://127.0.0.1:39281/v1/chat/completions',
      ollamaFallbackEndpoint: process.env.OLLAMA_HOST || 'http://127.0.0.1:11434',
      temperature: 0.2,
      maxTokens: 4096,
      contextWindow: 32768,
      costSavingMode: true,
      highPerformanceMode: true,
      systemInstructions:
        'You are ASMOSS, the local high-performance cost-saving model inside SHADOW OS. Deliver concise, accurate, high-signal engineering and reasoning output.',
    },
    router: {
      name: 'J',
      enabled: true,
      policy: 'cost-saver', // 'cost-saver' | 'balanced' | 'performance' | 'local-only' | 'claude-first'
      preferLocalAsmoss: true,
      autoEscalateCodeToClaude: true,
      fallbackChain: ['asmoss', 'cortex', 'claude', 'antigravity', 'gemini', 'muse', 'gpt', 'grok'],
      rules: [
        {
          id: 'rule-code',
          pattern: '\\b(refactor|architect|debug|fix|test|repo|git|patch|claude)\\b',
          target: 'claude',
          label: 'Code & Architecture -> Claude Code',
          enabled: true,
        },
        {
          id: 'rule-notes',
          pattern: '\\b(obsidian|note|vault|summarize|summary|draft|local|cost)\\b',
          target: 'asmoss',
          label: 'Notes & Summaries -> ASMOSS Local',
          enabled: true,
        },
        {
          id: 'rule-telemetry',
          pattern: '\\b(telemetry|latency|429|rate.?limit|status|sweep)\\b',
          target: 'grok',
          label: 'Telemetry -> Grok',
          enabled: true,
        },
      ],
      stats: {
        totalRouted: 0,
        localRouted: 0,
        cloudRouted: 0,
        tokensSavedLocally: 0,
        estimatedUsdSaved: 0,
        lastDecision: null,
        history: [],
      },
    },
    voice: {
      activeEngine: 'local', // 'local' | 'openai-live'
      autoSpeakResponses: false,
      local: {
        sttMode: 'browser-speech', // 'browser-speech' | 'local-whisper-http'
        sttEndpoint: process.env.LOCAL_STT_URL || 'http://127.0.0.1:8080/inference',
        ttsMode: 'browser-synthesis', // 'browser-synthesis' | 'local-tts-http'
        ttsEndpoint: process.env.LOCAL_TTS_URL || 'http://127.0.0.1:8880/v1/audio/speech',
        voiceName: 'default',
        rate: 1.0,
      },
      openaiLive: {
        model: process.env.OPENAI_REALTIME_MODEL || 'gpt-4o-realtime-preview',
        voice: 'verse',
        endpoint: 'https://api.openai.com/v1/realtime/sessions',
        ttsEndpoint: 'https://api.openai.com/v1/audio/speech',
        sttEndpoint: 'https://api.openai.com/v1/audio/transcriptions',
        instructions:
          'You are SHADOW OS Live Voice powered by OpenAI Realtime. Be concise, responsive, and clear.',
        hasApiKey: false,
        maskedKey: '',
      },
    },
    obsidian: {
      enabled: true,
      vaultPath: process.env.OBSIDIAN_VAULT_PATH || path.join(os.homedir(), 'Documents', 'SHADOW-Vault'),
      outputFolder: 'SHADOW-OS',
      autoSaveOutputs: false,
      includeFrontmatter: true,
    },
    openjarvis: {
      enabled: true,
      autoStartDaemon: true,
      endpoint: process.env.OPENJARVIS_URL || 'http://127.0.0.1:8000',
      defaultAgent: 'simple', // 'simple' | 'react' | 'orchestrator' | 'deep_research'
      defaultModel: process.env.OPENJARVIS_MODEL || 'qwen3:0.6b',
      useForSpeech: true,
      useForMemory: true,
    },
    customization: {
      operatorName: 'SHADOW',
      defaultTarget: 'j', // 'j' | 'asmoss' | 'cortex' | 'claude' | 'muse' | 'gpt' | 'grok' | 'gemini' | 'all'
      accentTheme: 'stark', // 'stark' | 'cyan' | 'emerald' | 'amber' | 'violet' | 'crimson' | 'ember'
      autoHideSidePanels: false,
      systemPromptPrefix: '',
      compactComposer: false,
    },
  };
}

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Sanitize and deep-merge saved capabilities against defaults (never returning raw API keys).
 */
export function sanitizeCapabilities(raw = {}, getSecretMeta = null) {
  const def = createDefaultCapabilities();
  const src = isPlainObject(raw) ? raw : {};

  const cortexKeyMeta = getSecretMeta ? getSecretMeta('cortex') : { hasApiKey: false, maskedKey: '' };
  const voiceKeyMeta = getSecretMeta ? getSecretMeta('openai-voice') : { hasApiKey: false, maskedKey: '' };

  const bSrc = isPlainObject(src.backends) ? src.backends : {};
  const ccSrc = isPlainObject(bSrc.claudeCode) ? bSrc.claudeCode : {};
  const cxSrc = isPlainObject(bSrc.cortex) ? bSrc.cortex : {};
  const lmSrc = isPlainObject(src.localModel) ? src.localModel : {};
  const rSrc = isPlainObject(src.router) ? src.router : {};
  const rStatsSrc = isPlainObject(rSrc.stats) ? rSrc.stats : {};
  const vSrc = isPlainObject(src.voice) ? src.voice : {};
  const vLocSrc = isPlainObject(vSrc.local) ? vSrc.local : {};
  const vOaiSrc = isPlainObject(vSrc.openaiLive) ? vSrc.openaiLive : {};
  const obsSrc = isPlainObject(src.obsidian) ? src.obsidian : {};
  const ojSrc = isPlainObject(src.openjarvis) ? src.openjarvis : {};
  const custSrc = isPlainObject(src.customization) ? src.customization : {};

  const policy = VALID_ROUTER_POLICIES.has(rSrc.policy) ? rSrc.policy : def.router.policy;
  const activeVoice = VALID_VOICE_ENGINES.has(vSrc.activeEngine) ? vSrc.activeEngine : def.voice.activeEngine;
  const accentTheme = VALID_ACCENT_THEMES.has(custSrc.accentTheme) ? custSrc.accentTheme : def.customization.accentTheme;

  const rules = Array.isArray(rSrc.rules)
    ? rSrc.rules
        .filter((r) => isPlainObject(r) && typeof r.pattern === 'string' && typeof r.target === 'string')
        .map((r, idx) => ({
          id: typeof r.id === 'string' && r.id.trim() ? r.id.trim() : `rule-${idx + 1}`,
          pattern: r.pattern.trim(),
          target: r.target.trim().toLowerCase(),
          label: typeof r.label === 'string' ? r.label.trim() : `${r.pattern} -> ${r.target}`,
          enabled: r.enabled !== false,
        }))
        .slice(0, 20)
    : def.router.rules;

  return {
    backends: {
      primary: typeof bSrc.primary === 'string' && bSrc.primary.trim() ? bSrc.primary.trim() : def.backends.primary,
      secondary: typeof bSrc.secondary === 'string' && bSrc.secondary.trim() ? bSrc.secondary.trim() : def.backends.secondary,
      claudeCode: {
        enabled: ccSrc.enabled !== undefined ? Boolean(ccSrc.enabled) : def.backends.claudeCode.enabled,
        preferCli: ccSrc.preferCli !== undefined ? Boolean(ccSrc.preferCli) : def.backends.claudeCode.preferCli,
        cliCommand: typeof ccSrc.cliCommand === 'string' && ccSrc.cliCommand.trim() ? ccSrc.cliCommand.trim() : def.backends.claudeCode.cliCommand,
        model: typeof ccSrc.model === 'string' && ccSrc.model.trim() ? ccSrc.model.trim() : def.backends.claudeCode.model,
        permissionMode: typeof ccSrc.permissionMode === 'string' && ccSrc.permissionMode.trim() ? ccSrc.permissionMode.trim() : def.backends.claudeCode.permissionMode,
        workingDir: typeof ccSrc.workingDir === 'string' ? ccSrc.workingDir.trim() : def.backends.claudeCode.workingDir,
      },
      cortex: {
        enabled: cxSrc.enabled !== undefined ? Boolean(cxSrc.enabled) : def.backends.cortex.enabled,
        endpoint: typeof cxSrc.endpoint === 'string' && cxSrc.endpoint.trim() ? cxSrc.endpoint.trim() : def.backends.cortex.endpoint,
        model: typeof cxSrc.model === 'string' && cxSrc.model.trim() ? cxSrc.model.trim() : def.backends.cortex.model,
        fallbackToOllama: cxSrc.fallbackToOllama !== undefined ? Boolean(cxSrc.fallbackToOllama) : def.backends.cortex.fallbackToOllama,
        ollamaEndpoint: typeof cxSrc.ollamaEndpoint === 'string' && cxSrc.ollamaEndpoint.trim() ? cxSrc.ollamaEndpoint.trim() : def.backends.cortex.ollamaEndpoint,
        temperature: Number.isFinite(Number(cxSrc.temperature)) ? Math.min(2, Math.max(0, Number(cxSrc.temperature))) : def.backends.cortex.temperature,
        maxTokens: Number.isFinite(Number(cxSrc.maxTokens)) ? Math.max(1, Math.round(Number(cxSrc.maxTokens))) : def.backends.cortex.maxTokens,
        hasApiKey: cortexKeyMeta.hasApiKey,
        maskedKey: cortexKeyMeta.maskedKey,
      },
    },
    localModel: {
      name: typeof lmSrc.name === 'string' && lmSrc.name.trim() ? lmSrc.name.trim() : def.localModel.name,
      modelId: typeof lmSrc.modelId === 'string' && lmSrc.modelId.trim() ? lmSrc.modelId.trim() : def.localModel.modelId,
      provider: ['cortex', 'ollama', 'auto'].includes(lmSrc.provider) ? lmSrc.provider : def.localModel.provider,
      endpoint: typeof lmSrc.endpoint === 'string' && lmSrc.endpoint.trim() ? lmSrc.endpoint.trim() : def.localModel.endpoint,
      ollamaFallbackEndpoint: typeof lmSrc.ollamaFallbackEndpoint === 'string' && lmSrc.ollamaFallbackEndpoint.trim()
        ? lmSrc.ollamaFallbackEndpoint.trim()
        : def.localModel.ollamaFallbackEndpoint,
      temperature: Number.isFinite(Number(lmSrc.temperature)) ? Math.min(2, Math.max(0, Number(lmSrc.temperature))) : def.localModel.temperature,
      maxTokens: Number.isFinite(Number(lmSrc.maxTokens)) ? Math.max(1, Math.round(Number(lmSrc.maxTokens))) : def.localModel.maxTokens,
      contextWindow: Number.isFinite(Number(lmSrc.contextWindow)) ? Math.max(512, Math.round(Number(lmSrc.contextWindow))) : def.localModel.contextWindow,
      costSavingMode: lmSrc.costSavingMode !== undefined ? Boolean(lmSrc.costSavingMode) : def.localModel.costSavingMode,
      highPerformanceMode: lmSrc.highPerformanceMode !== undefined ? Boolean(lmSrc.highPerformanceMode) : def.localModel.highPerformanceMode,
      systemInstructions: typeof lmSrc.systemInstructions === 'string' ? lmSrc.systemInstructions : def.localModel.systemInstructions,
    },
    router: {
      name: 'J',
      enabled: rSrc.enabled !== undefined ? Boolean(rSrc.enabled) : def.router.enabled,
      policy,
      preferLocalAsmoss: rSrc.preferLocalAsmoss !== undefined ? Boolean(rSrc.preferLocalAsmoss) : def.router.preferLocalAsmoss,
      autoEscalateCodeToClaude: rSrc.autoEscalateCodeToClaude !== undefined ? Boolean(rSrc.autoEscalateCodeToClaude) : def.router.autoEscalateCodeToClaude,
      fallbackChain: Array.isArray(rSrc.fallbackChain) && rSrc.fallbackChain.length > 0
        ? rSrc.fallbackChain.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().toLowerCase())
        : def.router.fallbackChain,
      rules,
      stats: {
        totalRouted: Number(rStatsSrc.totalRouted) || 0,
        localRouted: Number(rStatsSrc.localRouted) || 0,
        cloudRouted: Number(rStatsSrc.cloudRouted) || 0,
        tokensSavedLocally: Number(rStatsSrc.tokensSavedLocally) || 0,
        estimatedUsdSaved: Number(rStatsSrc.estimatedUsdSaved) || 0,
        lastDecision: isPlainObject(rStatsSrc.lastDecision) ? rStatsSrc.lastDecision : null,
        history: Array.isArray(rStatsSrc.history) ? rStatsSrc.history.slice(0, 20) : [],
      },
    },
    voice: {
      activeEngine: activeVoice,
      autoSpeakResponses: vSrc.autoSpeakResponses !== undefined ? Boolean(vSrc.autoSpeakResponses) : def.voice.autoSpeakResponses,
      local: {
        sttMode: ['browser-speech', 'local-whisper-http'].includes(vLocSrc.sttMode) ? vLocSrc.sttMode : def.voice.local.sttMode,
        sttEndpoint: typeof vLocSrc.sttEndpoint === 'string' && vLocSrc.sttEndpoint.trim() ? vLocSrc.sttEndpoint.trim() : def.voice.local.sttEndpoint,
        ttsMode: ['browser-synthesis', 'local-tts-http'].includes(vLocSrc.ttsMode) ? vLocSrc.ttsMode : def.voice.local.ttsMode,
        ttsEndpoint: typeof vLocSrc.ttsEndpoint === 'string' && vLocSrc.ttsEndpoint.trim() ? vLocSrc.ttsEndpoint.trim() : def.voice.local.ttsEndpoint,
        voiceName: typeof vLocSrc.voiceName === 'string' && vLocSrc.voiceName.trim() ? vLocSrc.voiceName.trim() : def.voice.local.voiceName,
        rate: Number.isFinite(Number(vLocSrc.rate)) ? Math.min(2, Math.max(0.5, Number(vLocSrc.rate))) : def.voice.local.rate,
      },
      openaiLive: {
        model: typeof vOaiSrc.model === 'string' && vOaiSrc.model.trim() ? vOaiSrc.model.trim() : def.voice.openaiLive.model,
        voice: typeof vOaiSrc.voice === 'string' && vOaiSrc.voice.trim() ? vOaiSrc.voice.trim() : def.voice.openaiLive.voice,
        endpoint: typeof vOaiSrc.endpoint === 'string' && vOaiSrc.endpoint.trim() ? vOaiSrc.endpoint.trim() : def.voice.openaiLive.endpoint,
        ttsEndpoint: typeof vOaiSrc.ttsEndpoint === 'string' && vOaiSrc.ttsEndpoint.trim() ? vOaiSrc.ttsEndpoint.trim() : def.voice.openaiLive.ttsEndpoint,
        sttEndpoint: typeof vOaiSrc.sttEndpoint === 'string' && vOaiSrc.sttEndpoint.trim() ? vOaiSrc.sttEndpoint.trim() : def.voice.openaiLive.sttEndpoint,
        instructions: typeof vOaiSrc.instructions === 'string' ? vOaiSrc.instructions : def.voice.openaiLive.instructions,
        hasApiKey: voiceKeyMeta.hasApiKey,
        maskedKey: voiceKeyMeta.maskedKey,
      },
    },
    obsidian: {
      enabled: obsSrc.enabled !== undefined ? Boolean(obsSrc.enabled) : def.obsidian.enabled,
      vaultPath: typeof obsSrc.vaultPath === 'string' ? obsSrc.vaultPath.trim() : def.obsidian.vaultPath,
      outputFolder: typeof obsSrc.outputFolder === 'string' ? obsSrc.outputFolder.trim() : def.obsidian.outputFolder,
      autoSaveOutputs: obsSrc.autoSaveOutputs !== undefined ? Boolean(obsSrc.autoSaveOutputs) : def.obsidian.autoSaveOutputs,
      includeFrontmatter: obsSrc.includeFrontmatter !== undefined ? Boolean(obsSrc.includeFrontmatter) : def.obsidian.includeFrontmatter,
    },
    openjarvis: {
      enabled: ojSrc.enabled !== undefined ? Boolean(ojSrc.enabled) : def.openjarvis.enabled,
      autoStartDaemon: ojSrc.autoStartDaemon !== undefined ? Boolean(ojSrc.autoStartDaemon) : def.openjarvis.autoStartDaemon,
      endpoint: typeof ojSrc.endpoint === 'string' && ojSrc.endpoint.trim() ? ojSrc.endpoint.trim().replace(/\/+$/, '') : def.openjarvis.endpoint,
      defaultAgent: ['simple', 'react', 'orchestrator', 'deep_research'].includes(ojSrc.defaultAgent)
        ? ojSrc.defaultAgent
        : def.openjarvis.defaultAgent,
      defaultModel: typeof ojSrc.defaultModel === 'string' && ojSrc.defaultModel.trim() ? ojSrc.defaultModel.trim() : def.openjarvis.defaultModel,
      useForSpeech: ojSrc.useForSpeech !== undefined ? Boolean(ojSrc.useForSpeech) : def.openjarvis.useForSpeech,
      useForMemory: ojSrc.useForMemory !== undefined ? Boolean(ojSrc.useForMemory) : def.openjarvis.useForMemory,
    },
    customization: {
      operatorName: typeof custSrc.operatorName === 'string' && custSrc.operatorName.trim() ? custSrc.operatorName.trim().slice(0, 32) : def.customization.operatorName,
      defaultTarget: typeof custSrc.defaultTarget === 'string' && custSrc.defaultTarget.trim() ? custSrc.defaultTarget.trim().toLowerCase() : def.customization.defaultTarget,
      accentTheme,
      autoHideSidePanels: custSrc.autoHideSidePanels !== undefined ? Boolean(custSrc.autoHideSidePanels) : def.customization.autoHideSidePanels,
      systemPromptPrefix: typeof custSrc.systemPromptPrefix === 'string' ? custSrc.systemPromptPrefix : def.customization.systemPromptPrefix,
      compactComposer: custSrc.compactComposer !== undefined ? Boolean(custSrc.compactComposer) : def.customization.compactComposer,
    },
  };
}

/**
 * J Model Router — chooses the optimal backend/model target (`asmoss`, `cortex`, `claude`, `muse`, `gpt`, `grok`, `gemini`)
 * based on router policy, custom rules, prompt complexity/intent, and live rate-limit availability.
 */
export function routeWithJ({ prompt = '', capabilities = null, bots = [] } = {}) {
  const caps = capabilities || createDefaultCapabilities();
  const router = caps.router || createDefaultCapabilities().router;
  const policy = router.policy || 'cost-saver';
  const cleanPrompt = String(prompt || '').trim();
  const botMap = new Map((bots || []).map((b) => [b.id, b]));
  const isAvailable = (targetId) => {
    if (targetId === 'asmoss' || targetId === 'cortex') return Boolean(caps.backends?.cortex?.enabled || caps.localModel?.modelId);
    if (targetId === 'openjarvis' || targetId === 'oj-react' || targetId === 'oj-research') {
      return caps.openjarvis?.enabled !== false;
    }
    const b = botMap.get(targetId);
    if (!b) return false;
    return b.status !== 'rate_limited' && b.status !== 'standby';
  };

  let chosenTarget = 'asmoss';
  let reason = 'Cost-saver default -> ASMOSS local model ($0 external API cost)';

  if (policy === 'local-only') {
    chosenTarget = 'asmoss';
    reason = 'Policy "local-only" -> strictly routed to local ASMOSS model ($0.00)';
  } else {
    // 1. Check custom routing rules first
    let matchedRule = null;
    for (const rule of router.rules || []) {
      if (!rule?.enabled || !rule.pattern) continue;
      try {
        const re = new RegExp(rule.pattern, 'i');
        if (re.test(cleanPrompt)) {
          matchedRule = rule;
          break;
        }
      } catch {
        // skip invalid user regex gracefully
      }
    }

    if (matchedRule && isAvailable(matchedRule.target)) {
      chosenTarget = matchedRule.target;
      reason = `Rule "${matchedRule.label || matchedRule.pattern}" -> ${chosenTarget.toUpperCase()}`;
    } else if (policy === 'claude-first') {
      chosenTarget = isAvailable('claude') ? 'claude' : 'asmoss';
      reason = chosenTarget === 'claude'
        ? 'Policy "claude-first" -> Claude Code primary backend'
        : 'Claude unavailable -> fallback to Cortex/ASMOSS secondary local backend';
    } else if (policy === 'performance') {
      const looksCode = /\b(code|function|class|refactor|debug|error|stack|api|sql|typescript|javascript|python|repo)\b/i.test(cleanPrompt);
      if (looksCode && isAvailable('claude')) {
        chosenTarget = 'claude';
        reason = 'Policy "performance" (coding/architecture) -> Claude Code primary backend';
      } else if (cleanPrompt.length > 260 && isAvailable('gpt')) {
        chosenTarget = 'gpt';
        reason = 'Policy "performance" (long synthesis) -> GPT';
      } else {
        chosenTarget = 'asmoss';
        reason = 'Policy "performance" (low-latency local) -> ASMOSS high-performance local model';
      }
    } else if (policy === 'balanced') {
      const looksHeavyCode = /\b(architect|refactor|debug|patch|multi-file|security|test suite)\b/i.test(cleanPrompt) || cleanPrompt.length > 420;
      if (looksHeavyCode && isAvailable('claude') && router.autoEscalateCodeToClaude !== false) {
        chosenTarget = 'claude';
        reason = 'Policy "balanced" (complex engineering) -> escalated to Claude Code primary backend';
      } else {
        chosenTarget = 'asmoss';
        reason = 'Policy "balanced" -> ASMOSS local model (cost-saving + fast)';
      }
    } else {
      // 'cost-saver' (default)
      const explicitClaude = /\b(claude code|use claude|deep audit)\b/i.test(cleanPrompt);
      if (explicitClaude && isAvailable('claude')) {
        chosenTarget = 'claude';
        reason = 'Policy "cost-saver" (explicit Claude request) -> Claude Code primary backend';
      } else {
        chosenTarget = 'asmoss';
        reason = 'Policy "cost-saver" -> ASMOSS local model ($0 API cost)';
      }
    }
  }

  // Fallback check if chosen cloud bot is rate-limited/standby
  if (!isAvailable(chosenTarget)) {
    const fallback = (router.fallbackChain || ['asmoss', 'cortex', 'claude', 'muse', 'gpt', 'grok', 'gemini']).find((id) => isAvailable(id)) || 'asmoss';
    reason = `${chosenTarget.toUpperCase()} unavailable -> fallback to ${fallback.toUpperCase()}`;
    chosenTarget = fallback;
  }

  const isLocal =
    chosenTarget === 'asmoss' ||
    chosenTarget === 'cortex' ||
    chosenTarget === 'muse' ||
    chosenTarget === 'openjarvis' ||
    chosenTarget === 'oj-react' ||
    chosenTarget === 'oj-research';
  return {
    router: 'J',
    policy,
    target: chosenTarget,
    isLocal,
    backend:
      chosenTarget === 'claude'
        ? 'claude-code'
        : chosenTarget === 'cortex'
          ? 'cortex'
          : chosenTarget === 'openjarvis' || chosenTarget === 'oj-react' || chosenTarget === 'oj-research'
            ? 'openjarvis'
            : chosenTarget === 'asmoss'
              ? (caps.localModel?.provider || 'cortex')
              : chosenTarget,
    model: chosenTarget === 'asmoss'
      ? (caps.localModel?.modelId || 'asmoss')
      : chosenTarget === 'cortex'
        ? (caps.backends?.cortex?.model || 'asmoss')
        : chosenTarget === 'openjarvis' || chosenTarget === 'oj-react' || chosenTarget === 'oj-research'
          ? (caps.openjarvis?.defaultModel || 'qwen3:0.6b')
          : (botMap.get(chosenTarget)?.model || caps.backends?.claudeCode?.model || ''),
    reason,
    ts: new Date().toISOString(),
  };
}
